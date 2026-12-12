/**
 * Real-browser Playwright E2E test suite for `peer-bus ui` Supervisor Console.
 *
 * Launches the built `dist/bus.js ui` binary against an isolated SQLite DB and
 * exercises real Chrome clicks, form submits, auth cookies, SSE live updates,
 * image attachments, theme toggles, and mobile viewport navigation.
 *
 * Cleanly skips when neither Playwright nor a local Chrome/Chromium binary is
 * installed (keeping `package.json` zero runtime dependencies).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { prepareAttachments } from "../src/attachments.ts";
import { SqliteBusStore } from "../src/store/sqlite.ts";

interface PlaywrightChromium {
	launch(opts: { executablePath?: string; headless: boolean }): Promise<PlaywrightBrowser>;
}
interface PlaywrightBrowser {
	newContext(opts?: Record<string, unknown>): Promise<PlaywrightContext>;
	close(): Promise<void>;
}
interface PlaywrightContext {
	newPage(): Promise<PlaywrightPage>;
	close(): Promise<void>;
}
interface PlaywrightLocator {
	first(): PlaywrightLocator;
	locator(selector: string, opts?: { hasText?: string | RegExp }): PlaywrightLocator;
	click(): Promise<void>;
	fill(value: string): Promise<void>;
	selectOption(value: string): Promise<void>;
	textContent(): Promise<string | null>;
	isVisible(): Promise<boolean>;
	count(): Promise<number>;
	waitFor(opts?: { state?: "visible" | "hidden" | "attached"; timeout?: number }): Promise<void>;
}
interface PlaywrightPage {
	goto(url: string, opts?: { waitUntil?: "domcontentloaded" | "load" }): Promise<unknown>;
	reload(opts?: { waitUntil?: "domcontentloaded" | "load" }): Promise<unknown>;
	locator(selector: string, opts?: { hasText?: string | RegExp }): PlaywrightLocator;
	waitForSelector(selector: string, opts?: { state?: "visible" | "hidden" | "attached"; timeout?: number }): Promise<unknown>;
	waitForFunction<T>(fn: (arg: T) => unknown, arg?: T, opts?: { timeout?: number }): Promise<unknown>;
	evaluate<R, A = undefined>(fn: (arg: A) => R, arg?: A): Promise<R>;
	setViewportSize(size: { width: number; height: number }): Promise<void>;
	on(event: "pageerror", listener: (err: Error) => void): void;
	on(event: "console", listener: (msg: { type(): string; text(): string }) => void): void;
	on(event: "response", listener: (res: { status(): number; url(): string }) => void): void;
}

const CHROME_CANDIDATES = [
	process.env.CHROME_PATH,
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/usr/bin/google-chrome",
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p && existsSync(p)));

function loadPlaywrightChromium(): PlaywrightChromium | null {
	const req = createRequire(import.meta.url);
	const candidates = [
		"playwright",
		process.env.PLAYWRIGHT_PATH,
		"/Users/dan/node_modules/playwright",
	].filter((p): p is string => Boolean(p));
	for (const id of candidates) {
		try {
			const mod = req(id) as { chromium?: PlaywrightChromium };
			if (mod && typeof mod.chromium?.launch === "function") return mod.chromium;
		} catch {
			// try next candidate
		}
	}
	return null;
}

const chromium = loadPlaywrightChromium();
const chromeExecutable = CHROME_CANDIDATES[0];
const busBin = resolve("dist/bus.js");
const canRunE2e = Boolean(chromium && chromeExecutable && existsSync(busBin));
const describeE2e = canRunE2e ? describe : describe.skip;

// Valid 64x64 raster PNG for attachment preview testing
const SAMPLE_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAARElEQVR4nO3PQREAAAgDoK1/aM3g" +
	"p5C2A0h3zpw5c+bMmTNnzpw5c+bMmTNnzpw5c+bMmTNnzpw5c+bMmTNnzpw5c+bMmT82A12AAQFT" +
	"hL6QAAAAAElFTkSuQmCC";

async function getFreePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const srv = net.createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => resolvePort(port));
		});
		srv.on("error", reject);
	});
}

async function waitForServer(baseUrl: string, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`${baseUrl}/`);
			if (res.status === 200) return;
		} catch {
			// retry
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`Timed out waiting for peer-bus ui at ${baseUrl}`);
}

describeE2e("Real-browser Playwright E2E (dist/bus.js ui)", () => {
	let browser: PlaywrightBrowser;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeAll(async () => {
		browser = await chromium!.launch({ executablePath: chromeExecutable, headless: true });
	}, 20_000);

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop()!;
			await fn();
		}
	});

	afterAll(async () => {
		if (browser) await browser.close();
	});

	async function startBuiltUi(
		dbPath: string,
		extraArgs: string[] = [],
		fixedPort?: number,
	): Promise<{ baseUrl: string; port: number; child: ChildProcess; stop: () => Promise<void> }> {
		const port = fixedPort ?? (await getFreePort());
		const baseUrl = `http://127.0.0.1:${port}`;
		const child = spawn(
			process.execPath,
			[busBin, "ui", "--host", "127.0.0.1", "--port", String(port), "--backend", "sqlite", "--path", dbPath, ...extraArgs],
			{ stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } },
		);
		const stop = async () => {
			if (!child.killed) {
				child.kill("SIGTERM");
				await new Promise<void>((r) => {
					const t = setTimeout(r, 1500);
					child.once("exit", () => {
						clearTimeout(t);
						r();
					});
				});
			}
		};
		cleanups.push(stop);
		await waitForServer(baseUrl);
		return { baseUrl, port, child, stop };
	}

	function createTempWorkspace() {
		const dir = mkdtempSync(join(tmpdir(), "peer-bus-e2e-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		return { dir, dbPath: join(dir, "bus.sqlite") };
	}

	function attachErrorWatchers(page: PlaywrightPage, allow401 = false) {
		const errors: string[] = [];
		page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
		page.on("console", (msg) => {
			if (msg.type() === "error") {
				if (allow401 && msg.text().includes("401")) return;
				errors.push(`console.error: ${msg.text()}`);
			}
		});
		page.on("response", (res) => {
			if (res.status() >= 500) errors.push(`HTTP ${res.status()} on ${res.url()}`);
		});
		return errors;
	}

	async function waitForCondition(check: () => Promise<boolean>, label: string, timeoutMs = 6000) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (await check()) return;
			await new Promise((r) => setTimeout(r, 40));
		}
		throw new Error(`Timed out waiting for condition: ${label}`);
	}

	async function expectNoHorizontalOverflow(page: PlaywrightPage) {
		const metrics = await page.evaluate(() => ({
			scrollWidth: document.documentElement.scrollWidth,
			bodyScrollWidth: document.body.scrollWidth,
			innerWidth: window.innerWidth,
		}));
		expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth + 1);
		expect(metrics.bodyScrollWidth).toBeLessThanOrEqual(metrics.innerWidth + 1);
	}

	test("default read-only mode hides write controls and rejects browser POST with 405", async () => {
		const { dbPath } = createTempWorkspace();
		const store = new SqliteBusStore(dbPath);
		await store.migrate();
		const s1 = { id: "ro-1", name: "earwig@Hades#ro01", host: "Hades", agent: "omp", cwd: "/Users/dan/code/earwig" };
		await store.heartbeat(s1, { status: "working", label: "Read-only inspection session" });
		const task = await store.createTask(s1, { title: "Prod cutover gate", channel: "deploy" });
		const claimed = await store.claimTask(s1, { id: task.id });
		await store.holdTask(task.id, claimed!.epoch, s1, "Approve prod cutover?");
		await store.close();

		const { baseUrl } = await startBuiltUi(dbPath);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForSelector("#roster-list button");

		expect(await page.locator("#mode-badge").textContent()).toBe("read-only");
		expect(await page.locator("#steer-dock").isVisible()).toBe(false);
		expect(await page.locator("#open-task-btn").isVisible()).toBe(false);
		expect(await page.locator("#open-schedule-btn").isVisible()).toBe(false);
		// Approval gate displays in read-only mode without Approve button
		expect(await page.locator("#approval-strip").textContent()).toContain("Approve prod cutover?");
		expect(await page.locator("#approval-strip button", { hasText: "Approve" }).count()).toBe(0);

		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);

		// Verify read-only server rejects POST from the browser with 405
		const postStatus = await page.evaluate(async () => {
			const res = await fetch("/api/send", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ to: "all", kind: "note", text: "blocked" }),
			});
			return res.status;
		});
		expect(postStatus).toBe(405);
	}, 20_000);

	test("token-gated --supervisor enforces unlock dialog, rejects wrong token, and persists cookie across reload", async () => {
		const { dbPath } = createTempWorkspace();
		const store = new SqliteBusStore(dbPath);
		await store.migrate();
		await store.heartbeat(
			{ id: "tok-1", name: "earwig@Hades#tok1", host: "Hades", agent: "omp", cwd: "/Users/dan/code/earwig" },
			{ status: "idle", label: "Token auth test session" },
		);
		await store.close();

		const { baseUrl } = await startBuiltUi(dbPath, ["--supervisor", "--token", "e2e-super-secret"]);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page, true);

		await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await page.locator("#auth-gate").waitFor({ state: "visible", timeout: 5000 });

		// Wrong token shows inline error and keeps dialog open
		await page.locator("#auth-token-input").fill("wrong-token");
		await page.locator('#auth-form button[type="submit"]').click();
		await page.locator("#auth-error").waitFor({ state: "visible", timeout: 5000 });
		expect(await page.locator("#auth-gate").isVisible()).toBe(true);

		// Correct token unlocks, loads roster, enables supervisor composer, and survives full reload
		await page.locator("#auth-token-input").fill("e2e-super-secret");
		await page.locator('#auth-form button[type="submit"]').click();
		await page.locator("#auth-gate").waitFor({ state: "hidden", timeout: 5000 });
		await page.waitForSelector("#roster-list button");
		expect(await page.locator("#steer-dock").isVisible()).toBe(true);

		await page.reload({ waitUntil: "domcontentloaded" });
		await page.waitForSelector("#roster-list button");
		expect(await page.locator("#auth-gate").isVisible()).toBe(false);
		expect(await page.locator("#roster-list").textContent()).toContain("Token auth test session");
		expect(errors).toEqual([]);
	}, 20_000);

	test("full interactive Supervisor workflows: inbox triage, approve+wake, create/release task, schedule/cancel, composer+SSE, attachments, theme, and mobile nav", async () => {
		const { dir, dbPath } = createTempWorkspace();
		const pngPath = join(dir, "diff-preview.png");
		writeFileSync(pngPath, Buffer.from(SAMPLE_PNG_BASE64, "base64"));

		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const sEarwigA = {
			id: "e2e-earwig-a",
			name: "earwig@Hades#khgt",
			host: "Hades",
			agent: "omp",
			cwd: "/Users/dan/code/earwig",
			model: "sparks/DeepSeek-V4.1-Flash-1017-TP3",
		};
		const sEarwigB = {
			id: "e2e-earwig-b",
			name: "earwig@Hades#bhj6",
			host: "Hades",
			agent: "omp",
			cwd: "/Users/dan/code/earwig",
			model: "openai-codex/gpt-6-astra",
		};
		const sOmarchy = {
			id: "e2e-omarchy",
			name: "omarchy@spark1#ul58",
			host: "spark1",
			agent: "codex",
			cwd: "/Users/dan/code/omarchy",
			model: "gpt-5.4",
		};
		await store.heartbeat(sEarwigA, {
			status: "working",
			label: "Unified Earwig app: Stripe webhook v2",
			activity: "Awaiting prod webhook cutover sign-off",
		});
		await store.heartbeat(sEarwigB, {
			status: "idle",
			label: "Unified Earwig app: Stripe webhook v2",
			activity: "Checking idempotency replay logs",
		});
		await store.heartbeat(sOmarchy, {
			status: "working",
			activity: "[Wait interrupted by message]",
		});
		await store.send(sOmarchy, "#omarchy", "note", "Building Wayland status tray icons");

		// Waiting human approval task
		const tGate = await store.createTask(sEarwigA, {
			title: "Cut over Stripe webhooks to v2",
			channel: "deploy",
		});
		const cGate = await store.claimTask(sEarwigA, { id: tGate.id, leaseSeconds: 600 });
		await store.holdTask(tGate.id, cGate!.epoch, sEarwigA, "Dry-run 148/148 passed. Cut over prod?");

		// Claimed task to test Release button
		const tClaimed = await store.createTask(sOmarchy, { title: "Render 32px monochrome tray icon", channel: "omarchy" });
		await store.claimTask(sOmarchy, { id: tClaimed.id, leaseSeconds: 300 });

		// Agent-to-agent ask (MUST NOT appear in Waiting on you)
		await store.send(sEarwigA, sEarwigB.id, "ask", "Internal peer check: have you begun file edits?", {
			channel: "unified-p2",
		});
		// Human-addressed ask (MUST appear in Waiting on you)
		const humanAsk = await store.send(sEarwigA, "all", "ask", "Keep legacy /webhooks/v1 returning 410 Gone?", {
			labels: { needs_human: "true" },
		});
		// Attachment message
		await store.send(sEarwigA, "#earwig", "note", "Attached webhook diff preview", {
			channel: "earwig",
			attachments: prepareAttachments([{ path: pngPath, name: "diff-preview.png" }]),
		});

		const { baseUrl } = await startBuiltUi(dbPath, ["--supervisor"]);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForSelector("#roster-list button");

		// 1. Inbox excludes agent-to-agent ask, shows human ask + approval gate (total = 2)
		expect(await page.locator("#nav-inbox-count").textContent()).toBe("2");
		const asksText = await page.locator("#inbox-asks").textContent();
		expect(asksText).toContain("Keep legacy /webhooks/v1 returning 410 Gone?");
		expect(asksText).toContain("→ all");
		expect(asksText).not.toContain("Internal peer check: have you begun file edits?");

		// 2. Default rail groups sessions by status: Waiting on supervisor -> Working (with pulse) -> Idle,
		//    cleans boilerplate activity via latest message, and supports 1-click Status <-> App toggle
		const groupKeys = await page.evaluate(() =>
			[...document.querySelectorAll("#roster-list .app-group")].map((g) => (g as HTMLElement).dataset.statusGroup),
		);
		expect(groupKeys).toEqual(["waiting", "working", "idle"]);
		expect(await page.locator('#roster-list [data-status-group="working"] .working-dots').count()).toBeGreaterThan(0);

		const rosterText = await page.locator("#roster-list").textContent();
		expect(rosterText).toContain("Waiting on supervisor");
		expect(rosterText).toContain("Working");
		expect(rosterText).toContain("Idle");
		expect(rosterText).toContain("DeepSeek-V4.1-Flash");
		expect(rosterText).toContain("gpt-6-astra");
		expect(rosterText).toContain("Awaiting prod webhook cutover sign-off");
		expect(rosterText).toContain("Checking idempotency replay logs");
		expect(rosterText).toContain("Building Wayland status tray icons");
		expect(rosterText).not.toContain("[Wait interrupted by message]");

		// Toggle to Workspace grouping and back to Status
		expect(await page.locator("#group-by-app").textContent()).toBe("Workspace");
		await page.locator("#group-by-app").click();
		const workspaceLabels = await page.evaluate(() =>
			[...document.querySelectorAll("#roster-list .app-label > span:first-child")].map((n) => n.textContent),
		);
		expect(workspaceLabels).toEqual(["earwig", "omarchy"]);
		await page.locator("#group-by-status").click();
		const restoredKeys = await page.evaluate(() =>
			[...document.querySelectorAll("#roster-list .app-group")].map((g) => (g as HTMLElement).dataset.statusGroup),
		);
		expect(restoredKeys).toEqual(["waiting", "working", "idle"]);

		// 3. Reply directly to the human ask from Inbox -> removes it from Waiting on you & persists reply_to
		await page.locator("#inbox-asks input.field").first().fill("Return 410 Gone immediately.");
		await page.locator("#inbox-asks button", { hasText: "Reply" }).first().click();
		await waitForCondition(async () => (await page.locator("#nav-inbox-count").textContent()) === "1", "inbox count -> 1");
		const persistedMsgs = await store.listMessages(20);
		expect(persistedMsgs.some((m) => m.reply_to === humanAsk.id && m.text === "Return 410 Gone immediately.")).toBe(true);

		// 4. Open session detail -> verify attachment PNG loaded, Events tab renders, then click Approve & wake
		await page.locator("#roster-list button", { hasText: "DeepSeek-V4.1-Flash" }).first().click();
		await page.waitForSelector("#view-detail:not(.hidden)");
		await waitForCondition(
			() =>
				page.evaluate(() => {
					const img = document.querySelector("#detail-attachments img.attach-preview") as HTMLImageElement | null;
					return Boolean(img && img.complete && img.naturalWidth > 0);
				}),
			"attachment PNG loaded",
		);
		await page.locator("#detail-tab-events").click();
		await page.waitForSelector("#detail-events:not(.hidden)");
		expect((await page.locator("#detail-events").textContent()) ?? "").toContain("task.held");
		await page.locator("#detail-tab-thread").click();

		await page.locator("#detail-gate input.field").fill("Approved for prod");
		await page.locator("#detail-gate button", { hasText: "Approve & wake" }).click();
		await waitForCondition(async () => (await page.locator("#nav-inbox-count").textContent()) === "0", "inbox count -> 0");
		const approvedTask = await store.getTask(tGate.id);
		expect(approvedTask?.status).toBe("claimed");
		expect(approvedTask!.epoch).toBeGreaterThan(cGate!.epoch);
		const wakeMsgs = await store.listMessages(20);
		expect(wakeMsgs.some((m) => m.text.includes(`[task #${tGate.id} approved]`) && m.text.includes("Approved for prod"))).toBe(true);

		// 5. Create a new task via inline drawer & Release the claimed task in Tasks view
		await page.locator("#open-task-btn").click();
		await page.locator("#new-task-title").fill("Verify Tailscale Serve HTTPS");
		await page.locator("#new-task-channel").fill("deploy");
		await page.locator('#new-task-form button[type="submit"]').click();
		await page.locator('.nav-item[data-view="tasks"]').click();
		await page.waitForSelector("#view-tasks:not(.hidden)");
		await waitForCondition(
			async () => ((await page.locator("#task-board").textContent()) ?? "").includes("Verify Tailscale Serve HTTPS"),
			"new task in board",
		);

		await page
			.locator("#task-board .task-row", { hasText: "Render 32px monochrome tray icon" })
			.locator("button", { hasText: "Release" })
			.click();
		await waitForCondition(async () => (await store.getTask(tClaimed.id))?.status === "open", "tClaimed released -> open");

		// 6. Schedule a message & cancel it in Scheduled view
		await page.locator("#open-schedule-btn").click();
		await page.locator("#sched-text").fill("Check webhook error rate in 30m");
		await page.locator('#new-schedule-form button[type="submit"]').click();
		await page.locator('.nav-item[data-view="scheduled"]').click();
		await page.waitForSelector("#view-scheduled:not(.hidden)");
		await waitForCondition(
			async () => ((await page.locator("#scheduled-list").textContent()) ?? "").includes("Check webhook error rate in 30m"),
			"scheduled message visible",
		);
		await page.locator("#scheduled-list button", { hasText: "Cancel" }).first().click();
		await waitForCondition(async () => (await page.locator("#scheduled-count").textContent()) === "0", "scheduled count -> 0");

		// 7. Send steer via sticky composer & verify out-of-band SSE live update without page reload
		await page.locator("#steer-kind").selectOption("steer");
		await page.locator("#steer-input").fill("Pause rollout after staging check");
		await page.locator("#steer-submit").click();
		await page.locator('.nav-item[data-view="messages"]').click();
		await page.waitForSelector("#view-messages:not(.hidden)");
		await waitForCondition(
			async () => ((await page.locator("#message-list").textContent()) ?? "").includes("Pause rollout after staging check"),
			"composer steer in feed",
		);

		await store.send(sOmarchy, "#omarchy", "note", "Out-of-band SSE live message arrived");
		await waitForCondition(
			async () => ((await page.locator("#message-list").textContent()) ?? "").includes("Out-of-band SSE live message arrived"),
			"SSE live message in feed",
		);

		// 8. Theme toggle + Mobile viewport navigation + zero horizontal overflow
		await page.locator("#theme-toggle").click();
		expect(await page.evaluate(() => document.documentElement.classList.contains("light"))).toBe(true);
		await expectNoHorizontalOverflow(page);

		await page.setViewportSize({ width: 390, height: 844 });
		await page.locator('.m-tab[data-tab="inbox"]').click();
		await page.waitForSelector("#view-inbox:not(.hidden)");
		expect(await page.locator("#m-header-title").textContent()).toBe("Inbox");
		await expectNoHorizontalOverflow(page);

		await page.locator('.m-tab[data-tab="apps"]').click();
		await page.waitForSelector("#mobile-roster-list button");
		await expectNoHorizontalOverflow(page);

		await page.locator("#mobile-roster-list button").first().click();
		await page.waitForSelector("#view-detail:not(.hidden)");
		await expectNoHorizontalOverflow(page);

		await page.locator("#m-back-btn").click();
		await page.waitForSelector("#view-inbox:not(.hidden)");

		await store.close();
		expect(errors).toEqual([]);
	}, 30_000);

	test("SSE automatically recovers from reconnecting to live after server restart without page reload", async () => {
		const { dbPath } = createTempWorkspace();
		const store = new SqliteBusStore(dbPath);
		await store.migrate();
		const s1 = { id: "rec-1", name: "earwig@Hades#rec1", host: "Hades", agent: "omp", cwd: "/Users/dan/code/earwig" };
		await store.heartbeat(s1, { status: "idle", label: "Before restart" });

		const first = await startBuiltUi(dbPath, ["--supervisor"]);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();

		await page.goto(first.baseUrl, { waitUntil: "domcontentloaded" });
		await waitForCondition(async () => (await page.locator("#conn-host").textContent()) === "live", "initial SSE live");

		// Kill server -> browser drops to "reconnecting"
		await first.stop();
		await waitForCondition(
			async () => (await page.locator("#conn-host").textContent()) === "reconnecting",
			"SSE enters reconnecting",
		);

		// Update DB while down, then restart server on the same port -> browser auto-recovers to "live" and refreshes data
		await store.heartbeat(s1, { status: "working", label: "Recovered after server restart" });
		await startBuiltUi(dbPath, ["--supervisor"], first.port);

		await waitForCondition(async () => (await page.locator("#conn-host").textContent()) === "live", "SSE recovers to live", 10_000);
		await waitForCondition(
			async () => ((await page.locator("#roster-list").textContent()) ?? "").includes("Recovered after server restart"),
			"snapshot refreshed on reconnect",
			8_000,
		);
		await store.close();
	}, 25_000);
});
