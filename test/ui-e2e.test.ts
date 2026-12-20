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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { prepareAttachments } from "../src/attachments.ts";
import { localHost } from "../src/store/index.ts";
import { SqliteBusStore } from "../src/store/sqlite.ts";

function execRawSql(dbPath: string, sql: string): void {
	const req = createRequire(import.meta.url);
	if ("Bun" in globalThis) {
		const { Database } = req("bun:sqlite") as { Database: new (p: string) => { exec(s: string): void; close(): void } };
		const db = new Database(dbPath);
		try {
			db.exec(sql);
		} finally {
			db.close();
		}
		return;
	}
	const { DatabaseSync } = req("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; close(): void } };
	const db = new DatabaseSync(dbPath);
	try {
		db.exec(sql);
	} finally {
		db.close();
	}
}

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
	nth(index: number): PlaywrightLocator;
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
	}, 45_000);

	async function startBuiltUi(
		dbPath: string,
		extraArgs: string[] = [],
		fixedPort?: number,
		extraEnv?: Record<string, string>,
	): Promise<{
		baseUrl: string;
		port: number;
		child: ChildProcess;
		generatedToken?: string;
		stop: () => Promise<void>;
	}> {
		const port = fixedPort ?? (await getFreePort());
		const baseUrl = `http://127.0.0.1:${port}`;
		const child = spawn(
			process.execPath,
			[busBin, "ui", "--host", "127.0.0.1", "--port", String(port), "--backend", "sqlite", "--path", dbPath, ...extraArgs],
			{ stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...extraEnv } },
		);
		let stdoutBuf = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBuf += chunk.toString("utf8");
		});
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
		const expectsAutoToken =
			(extraArgs.includes("--supervisor") || extraArgs.includes("--transcripts")) &&
			!extraArgs.includes("--token") &&
			!extraArgs.includes("--trust-tailscale") &&
			!extraArgs.includes("--no-auth-local") &&
			!extraEnv?.PEER_BUS_UI_TOKEN;
		if (expectsAutoToken) {
			const deadline = Date.now() + 2000;
			while (!/auth token \(one-time\):\s*([a-f0-9]{48})/.test(stdoutBuf) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
		}
		const tokMatch = /auth token \(one-time\):\s*([a-f0-9]{48})/.exec(stdoutBuf);
		return { baseUrl, port, child, generatedToken: tokMatch?.[1], stop };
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

		const { baseUrl } = await startBuiltUi(dbPath, ["--supervisor", "--no-auth-local"]);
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

		const first = await startBuiltUi(dbPath, ["--supervisor", "--no-auth-local"]);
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
		await startBuiltUi(dbPath, ["--supervisor", "--no-auth-local"], first.port);

		await waitForCondition(async () => (await page.locator("#conn-host").textContent()) === "live", "SSE recovers to live", 10_000);
		await waitForCondition(
			async () => ((await page.locator("#roster-list").textContent()) ?? "").includes("Recovered after server restart"),
			"snapshot refreshed on reconnect",
			8_000,
		);
		await store.close();
	}, 25_000);

	test("stale ghosts (>5m) stay out of Working/Idle, stale working (>2m) demotes to Idle, and same-PID subagents nest cleanly under their live parent", async () => {
		const { dbPath } = createTempWorkspace();
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const host = localHost();
		const sharedPid = process.pid;
		const otherLivePid = process.ppid > 1 ? process.ppid : process.pid;
		const now = Date.now();
		const isoAgo = (sec: number) => new Date(now - sec * 1000).toISOString();

		// 1. Parent + 2 live subagents + 26h ghost ALL sharing (localHost, sharedPid)
		await store.heartbeat(
			{ id: "p-main", name: `earwig@${host}#khgt`, host, agent: "omp", cwd: "/Users/dan/code/earwig", pid: sharedPid, model: "openai-codex/gpt-6-astra" },
			{ status: "idle", label: "Unified Earwig parent" },
		);
		await store.heartbeat(
			{ id: "p-sub1", name: `earwig@${host}#fua4`, host, agent: "omp", cwd: "/Users/dan/code/earwig", pid: sharedPid, model: "openai-codex/gpt-5.6-luna" },
			{ status: "working", label: "Subagent 1 active" },
		);
		await store.heartbeat(
			{ id: "p-sub2", name: `earwig@${host}#cien`, host, agent: "omp", cwd: "/Users/dan/code/earwig", pid: sharedPid, model: "sparks/DeepSeek-V4.1-Flash-1017-TP3" },
			{ status: "idle", label: "Subagent 2 idle" },
		);
		await store.heartbeat(
			{ id: "p-ghost", name: `earwig@${host}#bhj6`, host, agent: "omp", cwd: "/Users/dan/code/earwig", pid: sharedPid, model: "sparks/DeepSeek-V4.1-Flash-1017-TP3" },
			{ status: "working", label: "Ghost from yesterday" },
		);

		// 2. Stale working session (>2m, <=5m) with pid:null -> alive() keeps it (<300s), UI must demote to Idle (NOT Working)
		await store.heartbeat(
			{ id: "s-stalework", name: `omarchy@${host}#stwk`, host, agent: "omp", cwd: "/Users/dan/code/omarchy", pid: null },
			{ status: "working", label: "Stale working 3m ago" },
		);

		// 3. Same PID on a DIFFERENT host -> must NOT nest under localHost parent
		await store.heartbeat(
			{ id: "s-remote", name: "earwig@spark1#rem1", host: "spark1", agent: "omp", cwd: "/Users/dan/code/earwig", pid: sharedPid },
			{ status: "idle", label: "Remote spark1 same PID" },
		);

		// 4. Two pid:null sessions (e.g. agy) -> must NOT nest under each other
		await store.heartbeat(
			{ id: "s-null1", name: `code@${host}#nul1`, host, agent: "agy", cwd: "/Users/dan/code", pid: null },
			{ status: "idle", label: "Null PID session A" },
		);
		await store.heartbeat(
			{ id: "s-null2", name: `code@${host}#nul2`, host, agent: "agy", cwd: "/Users/dan/code", pid: null },
			{ status: "idle", label: "Null PID session B" },
		);

		// 5. Stale (>5m) local session with live PID that STILL holds a claimed task -> must stay visible in Waiting on supervisor!
		const staleHolderId = {
			id: "s-holder",
			name: `deploy@${host}#hold`,
			host,
			agent: "omp",
			cwd: "/Users/dan/code/deploy",
			pid: otherLivePid === sharedPid ? 1 : otherLivePid,
		};
		await store.heartbeat(staleHolderId, { status: "working", label: "Stale task holder" });
		const held = await store.createTask(staleHolderId, { title: "Long running migration", channel: "deploy" });
		await store.claimTask(staleHolderId, { id: held.id, leaseSeconds: 900 });

		await store.close();

		// Backdate started_at and last_seen directly in SQLite to mirror real production timestamps
		execRawSql(
			dbPath,
			`
			UPDATE sessions SET started_at = '${isoAgo(96012)}', last_seen = '${isoAgo(96012)}' WHERE id = 'p-ghost';
			UPDATE sessions SET started_at = '${isoAgo(7200)}', last_seen = '${isoAgo(10)}' WHERE id = 'p-main';
			UPDATE sessions SET started_at = '${isoAgo(1200)}', last_seen = '${isoAgo(10)}' WHERE id = 'p-sub1';
			UPDATE sessions SET started_at = '${isoAgo(600)}', last_seen = '${isoAgo(10)}' WHERE id = 'p-sub2';
			UPDATE sessions SET started_at = '${isoAgo(900)}', last_seen = '${isoAgo(180)}' WHERE id = 's-stalework';
			UPDATE sessions SET started_at = '${isoAgo(900)}', last_seen = '${isoAgo(600)}' WHERE id = 's-holder';
			`,
		);

		const { baseUrl } = await startBuiltUi(dbPath, ["--supervisor", "--no-auth-local"]);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForSelector("#roster-list button");

		// 1. Waiting on supervisor contains stale task holder (NOT hidden as a ghost!)
		const waitingText = (await page.locator('#roster-list [data-status-group="waiting"]').textContent()) ?? "";
		expect(waitingText).toContain("Stale task holder");

		// 2. Working contains ONLY the earwig parent tree (elevated because sub1 is working!) — NOT the 26h ghost or 3m stale-working session
		const workingGroup = page.locator('#roster-list [data-status-group="working"]');
		const workingText = (await workingGroup.textContent()) ?? "";
		expect(workingText).toContain("Unified Earwig parent");
		expect(workingText).toContain("2 subagents");
		expect(workingText).not.toContain("Ghost from yesterday");
		expect(workingText).not.toContain("Stale working 3m ago");
		expect(await workingGroup.locator(".working-dots").count()).toBeGreaterThan(0);

		// 3. Nested .subagent-tree under p-main contains ONLY p-sub1 and p-sub2 (NOT p-ghost, NOT s-remote, NOT null-pid)
		const subTree = page.locator('#roster-list .subagent-tree[data-parent-id="p-main"]');
		expect(await subTree.locator(".subagent-row").count()).toBe(2);
		const subTreeText = (await subTree.textContent()) ?? "";
		expect(subTreeText).toContain("Subagent 1 active");
		expect(subTreeText).toContain("Subagent 2 idle");
		expect(subTreeText).not.toContain("Ghost from yesterday");
		expect(subTreeText).not.toContain("Remote spark1 same PID");

		// 4. Idle contains s-stalework (demoted from Working), s-remote (different host), s-null1, s-null2 (independent pid:null)
		const idleText = (await page.locator('#roster-list [data-status-group="idle"]').textContent()) ?? "";
		expect(idleText).toContain("Stale working 3m ago");
		expect(idleText).toContain("Remote spark1 same PID");
		expect(idleText).toContain("Null PID session A");
		expect(idleText).toContain("Null PID session B");
		expect(idleText).not.toContain("Ghost from yesterday");
		// Only 1 .subagent-tree exists in the entire rail (pid:null and cross-host sessions were NOT nested)
		expect(await page.locator("#roster-list .subagent-tree").count()).toBe(1);

		// 5. Stale (>5m) section is collapsed by default with 1 ghost, and expands on click
		const staleDetails = page.locator('#roster-list details[data-status-group="stale"]');
		expect(await staleDetails.count()).toBe(1);
		expect(await page.evaluate(() => (document.querySelector('#roster-list details[data-status-group="stale"]') as HTMLDetailsElement)?.open)).toBe(false);
		await staleDetails.locator("summary").click();
		expect(await page.evaluate(() => (document.querySelector('#roster-list details[data-status-group="stale"]') as HTMLDetailsElement)?.open)).toBe(true);
		expect((await staleDetails.textContent()) ?? "").toContain("Ghost from yesterday");

		// 6. Workspace summary counts live trees + subagents + excludes stale ghost from active working count
		const inboxMeta = (await page.locator("#inbox-apps-meta").textContent()) ?? "";
		expect(inboxMeta).toContain("8 live");
		expect(inboxMeta).toContain("1 stale");
		const earwigWsText = (await page.locator("#inbox-apps-list .flat-row", { hasText: "earwig" }).textContent()) ?? "";
		expect(earwigWsText).toContain("1 working");
		expect(earwigWsText).toContain("2 subagents");

		// 7. Clicking a nested subagent opens its own detail workspace
		await subTree.locator(".subagent-row", { hasText: "Subagent 1 active" }).click();
		await page.waitForSelector("#view-detail:not(.hidden)");
		expect(await page.locator("#detail-title").textContent()).toBe("Subagent 1 active");
		expect((await page.locator("#detail-meta").textContent()) ?? "").toContain("~/code/earwig");

		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);
	}, 25_000);

	test("human readability: resolves UUID recipients to peer names, shortens unknown UUIDs, clamps long messages with Show more/less, and opens threads from reply link", async () => {
		const { dbPath } = createTempWorkspace();
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const knownUuid = "01a2675b-6316-759a-909d-c8aa9e59b13d";
		const unknownUuid = "12345678-1234-4123-8123-1234567890ab";
		const sender = {
			id: "read-sender",
			name: "earwig@Hades#afvn",
			host: localHost(),
			agent: "omp",
			cwd: "/Users/dan/code/earwig",
			pid: process.pid,
		};
		await store.heartbeat(sender, { status: "idle", label: "Readability check" });

		// Past message from an exited peer lets UI resolve knownUuid -> earwig#fua4 from message history
		const rootMsg = await store.send(
			{ id: knownUuid, name: "earwig@Hades#fua4" },
			sender.id,
			"ask",
			"Status now: have you begun file edits?",
		);
		const longBody =
			"Assignment #1387 acknowledged, but #1399 (23:20Z) stopped P1 and assigned it to fresh worker sfrn, so I am not implementing further. " +
			"Status: one file already created before the stop: worktrees/unified-earwig-app/Implementation/Webapp/unified_app/media_storage.py " +
			"(version-aware quarantine/evidence adapter: presign_post, inspect_quarantine, download_quarantine, put_evidence, open_evidence, delete_version).";
		await store.send(sender, knownUuid, "reply", longBody, { replyTo: rootMsg.id, channel: "unified-j05-p1" });
		await store.heartbeat(
			{ id: unknownUuid, name: "earwig@Hades#gone", host: "spark9", agent: "omp", cwd: "/Users/dan/code/earwig", pid: null },
			{ status: "idle" },
		);
		await store.send(sender, unknownUuid, "note", "Pinged unknown exited session.");
		await store.setStatus(unknownUuid, "offline");
		await store.close();

		const { baseUrl } = await startBuiltUi(dbPath, ["--supervisor", "--no-auth-local"]);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForSelector("#roster-list button");
		await page.locator('.nav-item[data-view="messages"]').click();
		await page.waitForSelector("#view-messages:not(.hidden)");

		const feedText = (await page.locator("#message-list").textContent()) ?? "";
		// Resolved knownUuid to earwig#fua4 and shortened unknownUuid to 12345678…
		expect(feedText).toContain("earwig#fua4");
		expect(feedText).not.toContain(knownUuid);
		expect(feedText).toContain("12345678…");
		expect(feedText).not.toContain(unknownUuid);

		// Long message starts clamped with Show more and toggles to Show less
		const expandBtn = page.locator("#message-list .expand-btn").first();
		expect(await expandBtn.textContent()).toBe("Show more");
		expect(await page.locator("#message-list .act-text.clamped").count()).toBe(1);
		await expandBtn.click();
		expect(await expandBtn.textContent()).toBe("Show less");
		expect(await page.locator("#message-list .act-text.clamped").count()).toBe(0);
		await expandBtn.click();
		expect(await expandBtn.textContent()).toBe("Show more");

		// Clicking reply #<id> opens the thread drawer directly
		await page.locator("#message-list button", { hasText: `reply #${rootMsg.id}` }).click();
		await page.waitForSelector("#thread-drawer:not(.hidden)");
		expect(await page.locator("#thread-messages .act-row").count()).toBe(2);

		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);
	}, 20_000);

	test("idle session with 0 bus messages auto-loads local omp/agy Transcript tab and reports remote host cleanly", async () => {
		const { dir, dbPath } = createTempWorkspace();
		const fakeHome = join(dir, "fake-home");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const host = localHost();
		const ompDir = join(fakeHome, ".omp", "agent", "sessions", "-Users-dan-code");
		mkdirSync(ompDir, { recursive: true });
		writeFileSync(
			join(ompDir, "2026-12-12T00-03-21-545Z_e2e-omp-yp4b.jsonl"),
			[
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-12T10:10:00Z",
					message: { role: "user", content: "Route 1 — hosted, wired into omp" },
				}),
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-12T10:11:00Z",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "PRIVATE_THINKING_MUST_NOT_SHOW" },
							{ type: "text", text: "Finished wiring hosted Route 1 into omp. Ready for your review." },
						],
					},
				}),
			].join("\n") + "\n",
			"utf8",
		);

		await store.heartbeat(
			{ id: "e2e-omp-yp4b", name: `code@${host}#yp4b`, host, agent: "omp", cwd: "/Users/dan/code", pid: process.pid },
			{ status: "idle", label: "Route 1 — hosted, wired into omp" },
		);
		await store.heartbeat(
			{ id: "e2e-rem-spark", name: "earwig@spark1#rem9", host: "spark1", agent: "omp", cwd: "/Users/dan/code/earwig", pid: null },
			{ status: "idle", label: "Remote spark1 worker" },
		);
		await store.close();

		const { baseUrl } = await startBuiltUi(dbPath, ["--supervisor", "--no-auth-local"], undefined, { HOME: fakeHome });
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForSelector("#roster-list button");

		// Click idle session with 0 peer-bus messages -> Transcript tab auto-selects and displays where it got to!
		await page.locator("#roster-list button", { hasText: "Route 1 — hosted, wired into omp" }).click();
		await page.waitForSelector("#view-detail:not(.hidden)");
		await waitForCondition(
			async () => ((await page.locator("#detail-transcript").textContent()) ?? "").includes("Finished wiring hosted Route 1 into omp"),
			"auto-loaded local omp transcript",
		);
		expect(await page.locator("#detail-transcript").isVisible()).toBe(true);
		expect(await page.locator("#detail-tab-transcript").textContent()).toBe("Transcript (2)");
		const trText = (await page.locator("#detail-transcript").textContent()) ?? "";
		expect(trText).toContain("Local omp transcript");
		expect(trText).toContain("Route 1 — hosted, wired into omp");
		expect(trText).not.toContain("PRIVATE_THINKING_MUST_NOT_SHOW");

		// Click remote session -> Transcript tab cleanly notes remote host
		await page.locator("#roster-list button", { hasText: "Remote spark1 worker" }).click();
		await page.locator("#detail-tab-transcript").click();
		await waitForCondition(
			async () => ((await page.locator("#detail-transcript").textContent()) ?? "").includes("spark1"),
			"remote transcript notice",
		);

		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);
	}, 20_000);

	test("Nodes strip renders live telemetry bars, updates via SSE, and gates Drain/Cancel controls to --supervisor mode", async () => {
		const { dbPath } = createTempWorkspace();
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const nodeId = "node:omarchy-e2e:4200:ef";
		const nodeIdent = { id: nodeId, name: "node@omarchy-e2e#ef", host: "omarchy-e2e", agent: "node" };
		const publishNodeTel = async (overrides: Partial<{ slots_busy: number; load_ratio: number; draining: boolean; active_task_ids: number[] }> = {}) => {
			await store.heartbeat(nodeIdent, {
				status: overrides.slots_busy ? "working" : "idle",
				label: overrides.draining ? "draining (0/4)" : `slots ${overrides.slots_busy ?? 1}/4`,
				meta: {
					role: "node",
					capabilities: ["linux", "x64", "rust", "codex"],
					node: {
						schema: "node/v1",
						slots_max: 4,
						slots_busy: overrides.slots_busy ?? 1,
						active_task_ids: overrides.active_task_ids ?? [],
						cpu_count: 16,
						load_1m: Number(((overrides.load_ratio ?? 0.24) * 16).toFixed(2)),
						load_ratio: overrides.load_ratio ?? 0.24,
						mem_free_mb: 24576,
						mem_total_mb: 32768,
						platform: "linux",
						arch: "x64",
						distro: "omarchy",
						gpu: null,
						allow_modes: ["compute", "agent"],
						allow_agents: ["codex"],
						allow_repos: ["danieljohnmorris/*"],
						max_load_ratio: 0.85,
						min_free_mem_mb: 1024,
						draining: overrides.draining ?? false,
						auth_mode: "hmac",
					},
				},
			});
		};

		const t = await store.createTask(nodeIdent, {
			title: "offload: cargo test --workspace",
			channel: "offload",
			labels: { kind: "offload", mode: "compute" },
		});
		await store.claimTask(nodeIdent, { id: t.id, leaseSeconds: 600 });
		await publishNodeTel({ slots_busy: 1, load_ratio: 0.24, draining: false, active_task_ids: [t.id] });

		// 1. Read-only mode: Nodes strip renders telemetry & active task chip, hides Drain/Cancel, and rejects POST with 405
		const roServer = await startBuiltUi(dbPath);
		const roCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		let roClosed = false;
		cleanups.push(async () => {
			if (!roClosed) await roCtx.close();
		});
		const roPage = await roCtx.newPage();
		const roErrors = attachErrorWatchers(roPage);

		await roPage.goto(roServer.baseUrl, { waitUntil: "domcontentloaded" });
		await roPage.waitForSelector("#nodes-strip-list .node-card");
		const roStripText = (await roPage.locator("#nodes-strip-sec").textContent()) ?? "";
		expect(roStripText).toContain("omarchy-e2e");
		expect(roStripText).toContain("slots 1/4");
		expect(roStripText).toContain("load 0.24");
		expect(roStripText).toContain("24/32G");
		expect(roStripText).toContain("cargo test --workspace");
		expect(await roPage.locator("#nodes-strip-list button[data-node-action]").count()).toBe(0);
		expect(await roPage.locator("#nodes-strip-list button[data-cancel-task-id]").count()).toBe(0);
		await expectNoHorizontalOverflow(roPage);
		expect(roErrors).toEqual([]);
		const roDrainStatus = await roPage.evaluate(async (nid: string) => {
			const res = await fetch("/api/nodes/" + encodeURIComponent(nid) + "/drain", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			});
			return res.status;
		}, nodeId);
		expect(roDrainStatus).toBe(405);
		roClosed = true;
		await roCtx.close();
		await roServer.stop();

		// 2. Supervisor mode: Drain, SSE telemetry update -> draining badge + Resume button, and Cancel active offload task
		const supServer = await startBuiltUi(dbPath, ["--supervisor", "--no-auth-local"]);
		const supCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		cleanups.push(() => supCtx.close());
		const page = await supCtx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(supServer.baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForSelector("#nodes-strip-list .node-card");
		expect(await page.locator('#nodes-strip-list button[data-node-action="drain"]').isVisible()).toBe(true);

		// Click Drain -> sends node_control=drain message to worker node
		await page.locator('#nodes-strip-list button[data-node-action="drain"]').click();
		await waitForCondition(async () => {
			const msgs = await store.recent(nodeId, 10);
			return msgs.some((m) => (m.meta?.data as Record<string, unknown> | undefined)?.node_control === "drain");
		}, "node drain control message");

		// Simulate node heartbeat reflecting draining=true & higher CPU load -> SSE pushes live update to browser
		await publishNodeTel({ slots_busy: 1, load_ratio: 0.72, draining: true, active_task_ids: [t.id] });
		await waitForCondition(
			async () => ((await page.locator("#nodes-strip-list").textContent()) ?? "").includes("load 0.72"),
			"SSE live node telemetry update",
		);
		expect(await page.locator("#nodes-strip-list .node-badge-draining").textContent()).toBe("draining");
		expect(await page.locator('#nodes-strip-list button[data-node-action="resume"]').isVisible()).toBe(true);

		// Click Cancel on the active offloaded task chip -> cancels task in store and removes chip
		await page.locator(`#nodes-strip-list button[data-cancel-task-id="${t.id}"]`).click();
		await waitForCondition(async () => (await store.getTask(t.id))?.status === "cancelled", "offload task cancelled via UI");
		await waitForCondition(
			async () => (await page.locator(`#nodes-strip-list .node-task-chip[data-task-id="${t.id}"]`).count()) === 0,
			"cancelled task chip removed from node card",
		);

		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);
		await store.close();
	}, 25_000);

	test("Slice 3 E2E: quiet structured-payload block reader expands handoff/v1, middle-truncation & Markdown toggle with zero CSP errors", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-bus-e2e-s3-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const dbPath = join(dir, "bus.sqlite");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const bob = { id: "codex:bob", name: "bob@hades", host: localHost(), agent: "codex" };
		await store.heartbeat(bob, { status: "idle", label: "handoff ready" });

		const longPath = "/Users/dan/code/peer-bus/packages/deeply-nested-workspace/src/renderers/structured-payload.ts";
		await store.send(bob, "#dev", "note", "Handoff round complete", {
			channel: "dev",
			data: {
				schema: "handoff/v1",
				status: "ready",
				summary: "Built quiet structured reader",
				facts: [
					{ statement: "Zero runtime deps", status: "active" },
					{ statement: "Legacy plain text only", status: "retired" },
				],
				files: [longPath],
				checks: [{ name: "vitest", status: "pass" }],
			},
		});

		await store.send(bob, "#dev", "note", "", {
			channel: "dev",
			data: {
				long_file: longPath,
				markdown_note: "## Notes\n- rendered safely with `code`\n- [evil](javascript:alert(1))",
			},
		});

		const server = await startBuiltUi(dbPath);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(server.baseUrl, { waitUntil: "domcontentloaded" });
		await page.locator('[data-view="messages"]').first().click();
		await page.waitForSelector("#message-list .data-block");

		// Prose + handoff/v1 starts collapsed, expands on click, switches to JSON tree
		const handoffBlock = page.locator("#message-list .data-block", { hasText: "handoff/v1" }).first();
		expect(await handoffBlock.locator(".data-body").isVisible()).toBe(false);
		await handoffBlock.locator(".data-toggle").click();
		await handoffBlock.locator(".handoff-summary").waitFor({ state: "visible" });
		expect(await handoffBlock.locator(".fact-retired").count()).toBe(1);
		await handoffBlock.locator(".jv-pill", { hasText: "JSON" }).click();
		await handoffBlock.locator(".jv-tree").waitFor({ state: "visible" });

		// Data-only block starts open -> middle-truncation ↗/↙ toggle & Markdown-in-string opt-in toggle
		const dataBlock = page.locator("#message-list .data-block", { hasText: "long_file" }).first();
		expect(await dataBlock.locator(".data-body").isVisible()).toBe(true);
		const truncBtn = dataBlock.locator(".jv-trunc-btn").first();
		expect((await truncBtn.textContent())?.trim()).toBe("↗");
		await truncBtn.click();
		expect((await truncBtn.textContent())?.trim()).toBe("↙");
		expect((await dataBlock.textContent()) ?? "").toContain(longPath);

		// Markdown defaults to text; clicking `markdown` renders .md-render safely without javascript: links
		expect(await dataBlock.locator(".md-render").count()).toBe(0);
		await dataBlock.locator(".jv-pill", { hasText: "markdown" }).click();
		await dataBlock.locator(".md-render").waitFor({ state: "visible" });
		expect(await dataBlock.locator(".md-render a").count()).toBe(0);
		expect((await dataBlock.locator(".md-render").textContent()) ?? "").toContain("rendered safely");

		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);
		await store.close();
	}, 25_000);

	test("Slice 4 E2E: ThreadProjector folds multi-round handoff + noise, toggles Raw/Projected, and auto-unlocks live SSE reply", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-bus-e2e-s4-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const dbPath = join(dir, "bus.sqlite");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const alice = { id: "claude:alice", name: "alice@hades", host: localHost(), agent: "claude" };
		const bob = { id: "codex:bob", name: "bob@hades", host: localHost(), agent: "codex" };
		const dan = { id: "cli:dan", name: "dan@hades", host: localHost(), agent: "cli" };
		await store.heartbeat(bob, { status: "idle", label: "thread projector e2e" });

		const r1 = await store.send(dan, "#dev", "note", "Ship thread projector");
		await store.send(bob, "#dev", "reply", "Round 1 WIP", {
			replyTo: r1.id,
			data: { schema: "handoff/v1", status: "in_progress", summary: "WIP", checks: [{ name: "tsc", status: "fail" }] },
		});
		await store.send(alice, "#dev", "reply", "ack", {
			replyTo: r1.id,
			meta: { loop_guard: { tripped: true } },
		});
		await store.send(bob, "#dev", "reply", "thanks", { replyTo: r1.id });
		await store.send(bob, "#dev", "reply", "Artifact carrier", {
			replyTo: r1.id,
			labels: { kind: "offload_carrier" },
		});
		await store.send(bob, "#dev", "reply", "Final ready handoff", {
			replyTo: r1.id,
			data: {
				schema: "handoff/v1",
				status: "ready",
				summary: "Ready for merge",
				branch: "feat/board-provenance-ui",
				checks: [{ name: "tsc", status: "pass" }, { name: "e2e", status: "pass" }],
			},
		});

		const server = await startBuiltUi(dbPath);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(server.baseUrl, { waitUntil: "domcontentloaded" });
		await page.locator('[data-view="messages"]').first().click();
		await page.waitForSelector("#message-list .act-row");

		// Open thread drawer on r1
		await page.locator("#message-list button", { hasText: `View thread #${r1.id}` }).first().click();
		await page.waitForSelector("#thread-drawer:not(.hidden)");
		await page.waitForSelector("#thread-facts:not(.hidden)");

		// Hoisted facts rendered & noise section collapsed by default
		const factsText = (await page.locator("#thread-facts").textContent()) ?? "";
		expect(factsText).toContain("ready");
		expect(factsText).toContain("feat/board-provenance-ui");
		expect(factsText).toContain("2 pass");

		const noiseSection = page.locator('#thread-messages .thread-sec[data-section-id="noise"]');
		expect(await noiseSection.locator(".thread-sec-body").isVisible()).toBe(false);

		// Click Raw -> shows all 6 messages flat chronologically & hides facts
		await page.locator("#thread-raw-toggle").click();
		expect(await page.locator("#thread-facts").isVisible()).toBe(false);
		expect(await page.locator("#thread-messages .thread-sec").count()).toBe(0);
		expect(await page.locator("#thread-messages .act-row").count()).toBe(6);

		// Click Projected -> restores sections
		await page.locator("#thread-raw-toggle").click();
		await page.waitForSelector('#thread-messages .thread-sec[data-section-id="noise"]');
		expect(await noiseSection.locator(".thread-sec-body").isVisible()).toBe(false);

		// Post a live noise-like reply while drawer is open -> SSE refreshes & automatically unlocks noise section!
		await store.send(alice, "#dev", "reply", "ok", { replyTo: r1.id });
		await waitForCondition(
			async () => await noiseSection.locator(".thread-sec-body").isVisible(),
			"live SSE reply unlocks folded noise section",
		);
		expect(await noiseSection.locator(".thread-new-dot").isVisible()).toBe(true);

		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);
		await store.close();
	}, 25_000);

	test("Supervisor Triage E2E: roster role/locks, pending_brief_edit Live vs Proposed diff approval, Pinned filter, and injection warning", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-bus-e2e-triage-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const dbPath = join(dir, "bus.sqlite");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const alice = { id: "codex:alice", name: "alice@hades", host: localHost(), agent: "codex", cwd: "/repo" };
		const bob = { id: "claude:bob", name: "bob@hades", host: localHost(), agent: "claude-code", cwd: "/repo" };
		await store.heartbeat(alice, { status: "idle", label: "auth work", meta: { repo: "peer-bus", branch: "feat/v1.8" } });
		await store.setSessionProfile(alice.id, { role: "backend", seat: "auth-owner" });
		await store.heartbeat(bob, { status: "idle", label: "review work" });
		await store.reserveTask(alice, { paths: ["src/auth/"], repo: "peer-bus" });

		const t = await store.createTask(alice, { title: "Rotate signing keys", body: "Keep old key 24h", channel: "auth" });
		await store.updateTask(t.id, bob, { title: "Rotate signing keys immediately", body: "Drop old key after 1h" });

		await store.send(alice, "#auth", "note", "Pinned ADR note", { labels: { pin: "adr" } });
		await store.send(bob, "#auth", "note", "Flagged peer message", {
			meta: { security: { injection_flagged: true, findings: ["system_prompt_override"] } },
		});

		const server = await startBuiltUi(dbPath, ["--supervisor", "--no-auth-local"]);
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
		cleanups.push(() => ctx.close());
		const page = await ctx.newPage();
		const errors = attachErrorWatchers(page);

		await page.goto(server.baseUrl, { waitUntil: "domcontentloaded" });
		await page.waitForSelector("#roster-list .agent-row");

		// 1. Roster shows role, seat, repo@branch & locks
		const rosterText = (await page.locator("#roster-list").textContent()) ?? "";
		expect(rosterText).toContain("role:backend");
		expect(rosterText).toContain("seat:auth-owner");
		expect(rosterText).toContain("locks:src/auth/");

		// 2. Inbox shows Live brief vs Proposed edit diff; clicking Approve promotes it cleanly!
		await page.waitForSelector(".brief-diff");
		const diffText = (await page.locator(".brief-diff").first().textContent()) ?? "";
		expect(diffText).toContain("Live brief");
		expect(diffText).toContain("Proposed edit");
		expect(diffText).toContain("Rotate signing keys immediately");

		await page.locator(".nudge-box button", { hasText: "Approve & wake" }).first().click();
		await waitForCondition(
			async () => (await store.getTask(t.id))?.title === "Rotate signing keys immediately",
			"supervisor UI approves human_only brief-edit hold",
		);

		// 3. Messages view shows injection warning and Pinned filter isolates pinned notes
		await page.locator('[data-view="messages"]').first().click();
		await page.waitForSelector("#message-list .act-warn-chip");
		await page.locator("#filter-pinned").click();
		await waitForCondition(
			async () => {
				const txt = (await page.locator("#message-list").textContent()) ?? "";
				return txt.includes("Pinned ADR note") && !txt.includes("Flagged peer message");
			},
			"Pinned toggle filters to pinned notes only",
		);

		await expectNoHorizontalOverflow(page);
		expect(errors).toEqual([]);
		await store.close();
	}, 25_000);

	test("Option A E2E (mobile + desktop): read-only disables transcripts, supervisor surfaces Errored cards, idle toggle, CLAIM Raw toggle, and chronological Codex chat bubbles", async () => {
		const { dir, dbPath } = createTempWorkspace();
		const fakeHome = join(dir, "home");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const host = localHost();
		const codexSid = "01a2913a-aaaa-bbbb-cccc-ddddeeeeffff";
		const dayDir = join(fakeHome, ".codex", "sessions", "2026", "12", "20");
		mkdirSync(dayDir, { recursive: true });
		writeFileSync(
			join(dayDir, `rollout-2026-12-20T10-00-00-${codexSid}.jsonl`),
			[
				JSON.stringify({
					timestamp: "2026-12-20T10:00:00Z",
					type: "event_msg",
					payload: { type: "user_message", message: "Review lightningcv and get Docker under 4 GB" },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T10:00:05Z",
					type: "response_item",
					payload: {
						type: "function_call",
						call_id: "c1",
						name: "edit_file",
						arguments: JSON.stringify({ Path: "/Users/dan/code/lightningcv/Dockerfile" }),
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T10:00:06Z",
					type: "response_item",
					payload: { type: "function_call_output", call_id: "c1", output: "ok" },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T10:00:08Z",
					type: "response_item",
					payload: {
						type: "custom_tool_call",
						call_id: "c2",
						name: "bash",
						input: "docker build --no-cache .",
					},
				}),
				JSON.stringify({
					timestamp: "2026-12-20T10:00:09Z",
					type: "response_item",
					payload: { type: "custom_tool_call_output", call_id: "c2", output: "Exit code: 0\nBuilt 2.9 GB" },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T10:00:10Z",
					type: "event_msg",
					payload: { type: "agent_message", message: "Switched to slim base; peak RSS dropped to 2.9 GB." },
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const activeCodex = {
			id: `codex:${codexSid}`,
			name: `lightningcv@${host}#11aa`,
			host,
			agent: "codex",
			cwd: "/Users/dan/code/lightningcv",
			pid: null,
		};
		const erroredOmp = {
			id: "omp-err-e2e",
			name: `earwig@${host}#1gp4`,
			host,
			agent: "omp",
			cwd: "/Users/dan/code/earwig",
			pid: null,
		};
		const idleSess = {
			id: "idle-other-99",
			name: `notes@${host}#99zz`,
			host,
			agent: "omp",
			cwd: "/Users/dan/code/notes",
			pid: null,
		};
		await store.heartbeat(activeCodex, { status: "working", label: "[lightningcv@low-mem] Low-mem Docker build" });
		await store.heartbeat(erroredOmp, {
			status: "idle",
			label: "✘ Retry failed after 10 attempts: Couldn't connect to spark1:8888",
		});
		await store.heartbeat(idleSess, { status: "idle", label: "Quiet idle repo" });
		await store.send(
			activeCodex,
			"#devices",
			"note",
			"RELEASE Fairphone 5 (FP5, serial 998877) — restored gesture bar after restart",
		);
		await store.close();

		// 1. Plain read-only mode: transcripts disabled cleanly (zero errors), human cards still work!
		const roServer = await startBuiltUi(dbPath, [], undefined, { HOME: fakeHome });
		const roCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
		cleanups.push(() => roCtx.close());
		const roPage = await roCtx.newPage();
		const roErrors = attachErrorWatchers(roPage);

		await roPage.goto(roServer.baseUrl, { waitUntil: "domcontentloaded" });
		await roPage.waitForSelector("#inbox-errors .error-box");
		expect((await roPage.locator("#inbox-errors").textContent()) ?? "").toContain("earwig · retry loop failed");
		expect((await roPage.locator("#inbox-errors").textContent()) ?? "").not.toContain("Open Chat Log");

		// Idle workspace hidden by default behind Show 1 idle toggle
		expect((await roPage.locator("#inbox-apps-list").textContent()) ?? "").not.toContain("notes");
		await roPage.locator("#inbox-toggle-idle").click();
		expect((await roPage.locator("#inbox-apps-list").textContent()) ?? "").toContain("notes");

		// Clicking session -> Transcript tab explains read-only gating cleanly without 403 error
		await roPage.locator("#inbox-apps-list .flat-row", { hasText: "lightningcv" }).first().click();
		await roPage.locator("#detail-tab-transcript").click();
		await waitForCondition(
			async () => ((await roPage.locator("#detail-transcript").textContent()) ?? "").includes("off in read-only mode"),
			"read-only transcript disabled notice",
		);

		// Feed tab shows human-parsed RELEASE card with working Raw / Clean toggle
		await roPage.locator('.m-tab[data-tab="messages"]').click();
		await roPage.waitForSelector("#message-list .human-msg-title");
		expect((await roPage.locator("#message-list").textContent()) ?? "").toContain("Released Fairphone 5");
		await roPage.locator("#message-list button", { hasText: "Raw" }).first().click();
		expect((await roPage.locator("#message-list").textContent()) ?? "").toContain("serial 998877");
		await roPage.locator("#message-list button", { hasText: "Clean" }).first().click();
		expect((await roPage.locator("#message-list").textContent()) ?? "").toContain("Released Fairphone 5");

		await expectNoHorizontalOverflow(roPage);
		expect(roErrors).toEqual([]);

		// 2. Supervisor mode on mobile (390x844) with default auto-token:
		//    verifies Unlock Gate blocks unauthenticated loopback access, unlocks via printed one-time token,
		//    then shows active previews + tool pills + chronological Codex chat bubbles!
		const supServer = await startBuiltUi(dbPath, ["--supervisor"], undefined, { HOME: fakeHome });
		expect(supServer.generatedToken).toMatch(/^[a-f0-9]{48}$/);
		const supCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
		cleanups.push(() => supCtx.close());
		const supPage = await supCtx.newPage();
		const supErrors = attachErrorWatchers(supPage, true);

		await supPage.goto(supServer.baseUrl, { waitUntil: "domcontentloaded" });
		await supPage.locator("#auth-gate").waitFor({ state: "visible", timeout: 5000 });
		await supPage.locator("#auth-token-input").fill(supServer.generatedToken!);
		await supPage.locator('#auth-form button[type="submit"]').click();
		await supPage.locator("#auth-gate").waitFor({ state: "hidden", timeout: 5000 });

		await supPage.waitForSelector("#inbox-apps-list .preview-quote");
		const appsText = (await supPage.locator("#inbox-apps-list").textContent()) ?? "";
		expect(appsText).toContain("peak RSS dropped to 2.9 GB");
		expect(appsText).toContain("Edited Dockerfile ✓");
		expect(appsText).toContain("Ran docker build --no-cache . ✓");

		// Jump straight into Chat log -> chronological bubbles (User first, Assistant second)
		await supPage.locator("#inbox-apps-list button", { hasText: "Chat log" }).first().click();
		await supPage.waitForSelector("#detail-transcript .chat-bubble");
		const bubbles = supPage.locator("#detail-transcript .chat-bubble");
		expect(await bubbles.count()).toBe(2);
		expect((await bubbles.nth(0).textContent()) ?? "").toContain("Review lightningcv and get Docker under 4 GB");
		expect((await bubbles.nth(1).textContent()) ?? "").toContain("peak RSS dropped to 2.9 GB");

		// Click tool pill to expand exact path detail, then toggle Tools off/on
		await supPage.locator("#detail-transcript button.tool-pill", { hasText: "Edited Dockerfile" }).click();
		expect((await supPage.locator("#detail-transcript .tool-detail-box").textContent()) ?? "").toContain(
			"/Users/dan/code/lightningcv/Dockerfile",
		);
		await supPage.locator("#detail-transcript button", { hasText: "Tools: on" }).click();
		expect(await supPage.locator("#detail-transcript .tool-pills").count()).toBe(0);
		await supPage.locator("#detail-transcript button", { hasText: "Tools: off" }).click();
		expect(await supPage.locator("#detail-transcript .tool-pills").count()).toBe(1);

		await expectNoHorizontalOverflow(supPage);
		expect(supErrors).toEqual([]);
	}, 30_000);
});
