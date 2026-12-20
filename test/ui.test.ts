import { afterEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { prepareAttachments } from "../src/attachments.ts";
import { BusError, MarkdownBusStore, PostgresBusStore, SqliteBusStore, localHost, type DbClient } from "../src/store/index.ts";
import { readLocalSessionTranscript } from "../src/transcript.ts";
import { createUiHandler, startUiServer, type UiRequestHandler } from "../src/ui.ts";

const DIST_BUS_BIN = fileURLToPath(new URL("../dist/bus.js", import.meta.url));
const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-ui-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

interface MockHttpResult {
	status: number;
	headers: Record<string, string>;
	body: string;
	bodyBuffer: Buffer;
}

async function invokeUi(
	handler: UiRequestHandler,
	path: string,
	options: {
		method?: string;
		headers?: Record<string, string>;
		body?: string | Buffer;
		remoteAddress?: string;
	} = {},
): Promise<MockHttpResult> {
	const rawBody =
		options.body === undefined
			? undefined
			: typeof options.body === "string"
				? Buffer.from(options.body, "utf8")
				: options.body;
	const stream = Readable.from(rawBody ? [rawBody] : []);
	const req = stream as unknown as IncomingMessage;
	req.method = options.method ?? "GET";
	req.url = path;
	req.headers = { host: "127.0.0.1:4173", ...normalizeHeaders(options.headers ?? {}) };
	if (options.remoteAddress !== undefined) {
		(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: options.remoteAddress };
	}

	let status = 200;
	const headers: Record<string, string> = {};
	const chunks: Buffer[] = [];
	const res = new EventEmitter() as unknown as {
		writeHead: (code: number, hdrs?: Record<string, string>) => unknown;
		write: (chunk: string | Buffer) => boolean;
		end: (chunk?: string | Buffer) => void;
	};
	let resolveDone!: () => void;
	const done = new Promise<void>((r) => {
		resolveDone = r;
	});

	res.writeHead = (code: number, hdrs?: Record<string, string>) => {
		status = code;
		if (hdrs) {
			for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
		}
		return res;
	};
	res.write = (chunk: string | Buffer) => {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
		return true;
	};
	res.end = (chunk?: string | Buffer) => {
		if (chunk !== undefined) {
			chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
		}
		resolveDone();
	};

	await handler.handleRequest(req, res as unknown as ServerResponse);
	await done;
	const bodyBuffer = Buffer.concat(chunks);
	return { status, headers, body: bodyBuffer.toString("utf8"), bodyBuffer };
}

function openMockSse(handler: UiRequestHandler, path = "/api/events") {
	const req = new EventEmitter() as unknown as IncomingMessage;
	req.method = "GET";
	req.url = path;
	req.headers = { host: "127.0.0.1:4173" };

	let status = 200;
	const headers: Record<string, string> = {};
	const events: string[] = [];
	let closed = false;
	const res = new EventEmitter() as unknown as {
		writeHead: (code: number, hdrs?: Record<string, string>) => unknown;
		write: (chunk: string | Buffer) => boolean;
		end: () => void;
	};
	res.writeHead = (code: number, hdrs?: Record<string, string>) => {
		status = code;
		if (hdrs) {
			for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
		}
		return res;
	};
	res.write = (chunk: string | Buffer) => {
		if (closed) throw new Error("stream closed");
		events.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
		return true;
	};
	res.end = () => {
		closed = true;
	};

	const started = handler.handleRequest(req, res as unknown as ServerResponse);
	return {
		started,
		events,
		get status() {
			return status;
		},
		headers,
		disconnect() {
			closed = true;
			(req as unknown as EventEmitter).emit("close");
		},
	};
}

function normalizeHeaders(hdrs: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(hdrs)) out[k.toLowerCase()] = v;
	return out;
}

class FakeClassList {
	private classes = new Set<string>();
	constructor(initial = "") {
		this.setFromString(initial);
	}
	setFromString(val: string) {
		this.classes.clear();
		for (const c of val.split(/\s+/).filter(Boolean)) this.classes.add(c);
	}
	toString() {
		return [...this.classes].join(" ");
	}
	add(...names: string[]) {
		for (const n of names) this.classes.add(n);
	}
	remove(...names: string[]) {
		for (const n of names) this.classes.delete(n);
	}
	contains(name: string) {
		return this.classes.has(name);
	}
	toggle(name: string, force?: boolean) {
		if (force === undefined) {
			if (this.classes.has(name)) {
				this.classes.delete(name);
				return false;
			}
			this.classes.add(name);
			return true;
		}
		if (force) this.classes.add(name);
		else this.classes.delete(name);
		return force;
	}
}

class FakeElement {
	tagName: string;
	id = "";
	dataset: Record<string, string> = {};
	value = "";
	type = "";
	href = "";
	src = "";
	alt = "";
	target = "";
	rel = "";
	title = "";
	disabled = false;
	childNodes: FakeElement[] = [];
	classList: FakeClassList;
	private _text = "";
	private attrs = new Map<string, string>();
	private listeners = new Map<string, ((ev: unknown) => void)[]>();

	constructor(tag: string, className = "") {
		this.tagName = tag.toUpperCase();
		this.classList = new FakeClassList(className);
	}

	get className(): string {
		return this.classList.toString();
	}
	set className(val: string) {
		this.classList.setFromString(val);
	}
	get textContent(): string {
		if (this.childNodes.length === 0) return this._text;
		return this._text + this.childNodes.map((c) => c.textContent).join("");
	}
	set textContent(val: string) {
		this._text = String(val);
		this.childNodes = [];
	}
	get innerHTML(): string {
		throw new Error("innerHTML access forbidden");
	}
	set innerHTML(_val: string) {
		throw new Error("innerHTML mutation forbidden");
	}
	setAttribute(name: string, val: string) {
		if (name.toLowerCase() === "style") {
			throw new Error("inline style attribute forbidden under strict CSP");
		}
		this.attrs.set(name.toLowerCase(), String(val));
	}
	getAttribute(name: string): string | null {
		return this.attrs.get(name.toLowerCase()) ?? null;
	}
	removeAttribute(name: string): void {
		this.attrs.delete(name.toLowerCase());
	}
	appendChild(child: FakeElement): FakeElement {
		this.childNodes.push(child);
		return child;
	}
	replaceChildren(...nodes: FakeElement[]): void {
		this._text = "";
		this.childNodes = [...nodes];
	}
	addEventListener(type: string, fn: (ev: unknown) => void): void {
		const arr = this.listeners.get(type) ?? [];
		arr.push(fn);
		this.listeners.set(type, arr);
	}
	dispatch(type: string, ev: unknown = { preventDefault() {} }): void {
		for (const fn of this.listeners.get(type) ?? []) fn(ev);
	}
	querySelectorAll(selector: string): FakeElement[] {
		const out: FakeElement[] = [];
		const cls = selector.startsWith(".") ? selector.slice(1) : "";
		const walk = (node: FakeElement) => {
			if (cls && node.classList.contains(cls)) out.push(node);
			for (const c of node.childNodes) walk(c);
		};
		for (const c of this.childNodes) walk(c);
		return out;
	}
	querySelector(selector: string): FakeElement | null {
		return this.querySelectorAll(selector)[0] ?? null;
	}
}

describe("Local Web Inspector (peer-bus ui, FR-18..FR-21)", () => {
	test("enforces loopback binding, DNS-rebinding Host 403, read-only 405, strict CSP, and zero inline script/style", async () => {
		const dir = makeTempDir();
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();

			// Refuses non-loopback host without allowRemote
			await expect(startUiServer(store, { host: "0.0.0.0", port: 0 })).rejects.toThrow(BusError);

			// Real loopback listen works and closes cleanly
			const serverHandle = await startUiServer(store, { host: "127.0.0.1", port: 0 });
			expect(serverHandle.host).toBe("127.0.0.1");
			expect(serverHandle.port).toBeGreaterThan(0);
			expect(serverHandle.url).toBe(`http://127.0.0.1:${serverHandle.port}`);
			await serverHandle.close();

			const handler = createUiHandler(store, { host: "127.0.0.1", pollIntervalMs: 80 });
			try {
				const html = await invokeUi(handler, "/");
				expect(html.status).toBe(200);
				expect(html.headers["x-content-type-options"]).toBe("nosniff");
				expect(html.headers["x-frame-options"]).toBe("DENY");
				expect(html.headers["referrer-policy"]).toBe("no-referrer");
				expect(html.headers["content-security-policy"]).toContain("script-src 'self'");
				expect(html.headers["content-security-policy"]).toContain("style-src 'self'");
				expect(html.body).not.toMatch(/https?:\/\//i);
				expect(html.body).not.toMatch(/\sstyle=/i);
				expect(html.body).not.toMatch(/<script>[^<]/i);

				const headRes = await invokeUi(handler, "/", { method: "HEAD" });
				expect(headRes.status).toBe(200);
				expect(headRes.body).toBe("");

				const fav = await invokeUi(handler, "/favicon.ico");
				expect(fav.status).toBe(204);

				const manifest = await invokeUi(handler, "/manifest.json");
				expect(manifest.status).toBe(200);
				expect(manifest.headers["content-type"]).toContain("application/manifest+json");
				expect(manifest.body).not.toMatch(/https?:\/\//i);
				expect(JSON.parse(manifest.body).display).toBe("standalone");

				const icon = await invokeUi(handler, "/icon.svg");
				expect(icon.status).toBe(200);
				expect(icon.headers["content-type"]).toContain("image/svg+xml");
				expect(icon.body).not.toMatch(/https?:\/\//i);

				const css = await invokeUi(handler, "/app.css");
				expect(css.status).toBe(200);
				expect(css.headers["content-type"]).toContain("text/css");
				expect(css.body).not.toMatch(/https?:\/\//i);
				// Responsive desktop + mobile breakpoints and overflow protection
				expect(css.body).toContain("overflow-x: hidden");
				expect(css.body).toContain("@media (max-width: 760px)");
				expect(css.body).toContain(".mobile-only");

				const js = await invokeUi(handler, "/app.js");
				expect(js.status).toBe(200);
				expect(js.headers["content-type"]).toContain("javascript");
				expect(js.body).not.toContain("innerHTML");
				expect(js.body).not.toMatch(/https?:\/\//i);

				// DNS-rebinding defense: evil Host header -> 403
				const rebind = await invokeUi(handler, "/api/snapshot", {
					headers: { Host: "evil.example:4173" },
				});
				expect(rebind.status).toBe(403);

				// Localhost & IPv6 loopback Host headers accepted
				expect((await invokeUi(handler, "/api/snapshot", { headers: { Host: "localhost:4173" } })).status).toBe(200);
				expect((await invokeUi(handler, "/api/snapshot", { headers: { Host: "[::1]:4173" } })).status).toBe(200);

				// Read-only: POST/PUT/DELETE -> 405 with Allow header
				for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
					const res = await invokeUi(handler, "/api/snapshot", { method });
					expect(res.status).toBe(405);
					expect(res.headers.allow).toBe("GET, HEAD");
				}
			} finally {
				handler.close();
			}

			// allowRemote allows non-loopback Host headers
			const remoteHandler = createUiHandler(store, { host: "0.0.0.0", allowRemote: true });
			try {
				const ok = await invokeUi(remoteHandler, "/api/snapshot", { headers: { Host: "10.0.0.5:4173" } });
				expect(ok.status).toBe(200);
			} finally {
				remoteHandler.close();
			}
		} finally {
			await store.close();
		}
	});

	test("serves seeded snapshot filters, threads, disjoint task buckets, XSS-literal payloads, SSE live updates, and pauses polling with 0 clients", async () => {
		const dir = makeTempDir();
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const host = localHost();
			const omp = { id: "omp-1", name: "app@h#1111", host, agent: "omp", model: "claude", pid: process.pid };
			const agy = { id: "agy:2222-aaaa", name: "api@h#2222", host, agent: "agy", model: "gemini", pid: process.pid };
			await store.heartbeat(omp, { status: "working", label: "building auth" });
			await store.heartbeat(agy, { status: "idle", label: "reviewing PR" });

			// Seed 2 channels + 3-message thread + XSS payload
			const m1 = await store.send(omp, "#auth/api", "note", "Root <script>window.__xss=1</script>", {
				labels: { kind: "bug" },
			});
			const m2 = await store.send(agy, "#auth/api", "reply", "Investigating token race", { replyTo: m1.id });
			const m3 = await store.send(omp, "#auth/api", "reply", "Fix ready", { replyTo: m2.id });
			await store.send(omp, "#dev", "note", "General dev update");

			// Seed 4 tasks: completed, ready, claimed, blocked
			const tDone = await store.createTask(omp, { title: "Completed task", channel: "dev" });
			await store.claimTask(omp, { id: tDone.id });
			await store.completeTask(tDone.id, 1, omp, "done");

			const tClaimed = await store.createTask(omp, { title: "Claimed task", channel: "auth" });
			await store.claimTask(agy, { id: tClaimed.id, leaseSeconds: 300 });

			const tReady = await store.createTask(omp, { title: "Ready task", channel: "auth" });
			const tBlocked = await store.createTask(omp, {
				title: "Blocked task",
				channel: "auth",
				needs: [tClaimed.id],
			});

			// Seed 1 pending scheduled message
			await store.scheduleMessage(omp, { to: "#dev", text: "Check CI later", deliverInSeconds: 600 });

			// Spy on store.stats() to prove 0 polling when 0 SSE clients are connected
			let statsCalls = 0;
			const origStats = store.stats.bind(store);
			store.stats = async () => {
				statsCalls++;
				return await origStats();
			};

			const handler = createUiHandler(store, { host: "127.0.0.1", pollIntervalMs: 60 });
			try {
				// 0 SSE clients -> wait 220ms -> 0 stats calls
				await new Promise((r) => setTimeout(r, 220));
				expect(statsCalls).toBe(0);

				// Snapshot unfiltered
				const snapRes = await invokeUi(handler, "/api/snapshot");
				expect(snapRes.status).toBe(200);
				const snap = JSON.parse(snapRes.body) as {
					backend: string;
					sessions: { id: string }[];
					channels: { channel: string }[];
					messages: { id: number; text: string }[];
					tasks: { id: number; effective_state: string }[];
					scheduled: { id: number }[];
				};
				expect(snap.backend).toBe("sqlite");
				expect(snap.sessions).toHaveLength(2);
				expect(snap.channels.map((c) => c.channel).sort()).toEqual(["auth/api", "dev"]);
				expect(snap.messages.some((m) => m.text.includes("<script>window.__xss=1</script>"))).toBe(true);
				expect(snap.scheduled).toHaveLength(1);
				expect(snap.tasks.find((t) => t.id === tDone.id)?.effective_state).toBe("completed");
				expect(snap.tasks.find((t) => t.id === tClaimed.id)?.effective_state).toBe("claimed");
				expect(snap.tasks.find((t) => t.id === tReady.id)?.effective_state).toBe("ready");
				expect(snap.tasks.find((t) => t.id === tBlocked.id)?.effective_state).toBe("blocked");

				// Filtered snapshot (messages by channel + label + search; tasks by channel + task_status)
				const filtered = JSON.parse(
					(await invokeUi(handler, "/api/snapshot?channel=auth&label=kind%3Dbug&search=xss")).body,
				) as { messages: { id: number }[] };
				expect(filtered.messages.map((m) => m.id)).toEqual([m1.id]);

				const readyTasks = JSON.parse(
					(await invokeUi(handler, "/api/snapshot?channel=auth&task_status=ready")).body,
				) as { tasks: { id: number }[] };
				expect(readyTasks.tasks.map((t) => t.id)).toEqual([tReady.id]);

				// Thread endpoint: 200, 400, 404
				const thRes = await invokeUi(handler, `/api/thread/${m3.id}`);
				expect(thRes.status).toBe(200);
				const thJson = JSON.parse(thRes.body) as { root_id: number; messages: { id: number }[] };
				expect(thJson.root_id).toBe(m1.id);
				expect(thJson.messages.map((m) => m.id)).toEqual([m1.id, m2.id, m3.id]);
				expect((await invokeUi(handler, "/api/thread/abc")).status).toBe(400);
				expect((await invokeUi(handler, "/api/thread/99999")).status).toBe(404);

				// SSE stream emits `ready`, then `changed` on due schedule materialization,
				// then stops polling once client disconnects
				const sse = openMockSse(handler);
				await sse.started;
				expect(sse.status).toBe(200);
				expect(sse.headers["content-type"]).toContain("text/event-stream");
				expect(sse.events.some((e) => e.includes("event: ready"))).toBe(true);
				expect(handler.activeClientCount()).toBe(1);

				await store.scheduleMessage(omp, {
					to: "#dev",
					text: "due in SSE",
					deliverInSeconds: 1,
					nowMs: Date.now() - 2000,
				});
				for (let i = 0; i < 30 && !sse.events.some((e) => e.includes("event: changed")); i++) {
					await new Promise((r) => setTimeout(r, 40));
				}
				expect(sse.events.some((e) => e.includes("event: changed"))).toBe(true);

				// Disconnect SSE client -> poll loop MUST stop (0 further stats calls)
				sse.disconnect();
				expect(handler.activeClientCount()).toBe(0);
				await new Promise((r) => setTimeout(r, 120));
				const countAfterClose = statsCalls;
				await new Promise((r) => setTimeout(r, 250));
				expect(statsCalls).toBe(countAfterClose);
			} finally {
				handler.close();
			}
		} finally {
			await store.close();
		}
	});

	test("embedded /app.js renders seeded UI DOM safely with XSS literal, preserved SSE filters, 4 disjoint task buckets, and ticking lease countdown", async () => {
		const dir = makeTempDir("peer-bus-ui-dom-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const host = localHost();
			const omp = { id: "omp-1", name: "app@h#1111", host, agent: "omp", model: "claude", pid: process.pid };
			const agy = { id: "agy:2222-aaaa", name: "api@h#2222", host, agent: "agy", model: "gemini", pid: process.pid };
			await store.heartbeat(omp, { status: "working", label: "building auth" });
			await store.heartbeat(agy, { status: "idle", label: "reviewing PR" });
			const m1 = await store.send(omp, "#auth/api", "note", "Root <script>window.__xss=1</script>", {
				labels: { kind: "bug" },
			});
			await store.addReaction(m1.id, omp, "ack");
			await store.addReaction(m1.id, agy, "ack");
			await store.addReaction(m1.id, agy, "eyes");
			const m2 = await store.send(agy, "#auth/api", "reply", "Investigating", { replyTo: m1.id });
			await store.send(omp, "#auth/api", "reply", "Done", { replyTo: m2.id });
			await store.send(omp, "#dev", "note", "Dev note");

			const tDone = await store.createTask(omp, { title: "Completed task", channel: "dev" });
			await store.claimTask(omp, { id: tDone.id });
			await store.completeTask(tDone.id, 1, omp, "ok");
			const tClaimed = await store.createTask(omp, { title: "Claimed task", channel: "auth" });
			await store.claimTask(agy, { id: tClaimed.id, leaseSeconds: 180 });
			await store.createTask(omp, { title: "Ready task", channel: "auth" });
			await store.createTask(omp, { title: "Blocked task", channel: "auth", needs: [tClaimed.id] });
			await store.scheduleMessage(omp, { to: "#dev", text: "Check later", deliverInSeconds: 600 });

			const handler = createUiHandler(store, { host: "127.0.0.1" });
			try {
				const htmlRes = await invokeUi(handler, "/");
				const jsRes = await invokeUi(handler, "/app.js");

				// Build a strict FakeDOM matching every id and class referenced by INDEX_HTML
				const root = new FakeElement("body");
				const byId = new Map<string, FakeElement>();
				const idMatches = [...htmlRes.body.matchAll(/id="([^"]+)"/g)];
				for (const m of idMatches) {
					const el = new FakeElement("div");
					el.id = m[1]!;
					byId.set(el.id, el);
					root.appendChild(el);
				}
				const messagesGrid = new FakeElement("div", "messages-grid");
				root.appendChild(messagesGrid);
				for (const tab of ["inbox", "apps", "tasks", "messages"]) {
					const btn = new FakeElement("button", tab === "inbox" ? "tab-btn active" : "tab-btn");
					btn.dataset.tab = tab;
					root.appendChild(btn);
				}
				for (const view of ["inbox", "tasks", "scheduled", "messages"]) {
					const btn = new FakeElement("button", view === "inbox" ? "nav-item active" : "nav-item");
					btn.dataset.view = view;
					root.appendChild(btn);
				}

				const fetchedUrls: string[] = [];
				const consoleErrors: unknown[] = [];
				const intervals: (() => void)[] = [];
				let sseInstance: {
					onopen?: () => void;
					listeners: Map<string, (() => void)[]>;
				} | null = null;
				const storage = new Map<string, string>();
				const docEl = new FakeElement("html");

				const sandbox: Record<string, unknown> = {
					URLSearchParams,
					Date,
					Math,
					Map,
					Set,
					Array,
					Object,
					String,
					Number,
					RegExp,
					JSON,
					encodeURIComponent,
					console: {
						error: (...a: unknown[]) => consoleErrors.push(a),
						warn: (...a: unknown[]) => consoleErrors.push(a),
						log: () => {},
					},
					localStorage: {
						getItem: (k: string) => storage.get(k) ?? null,
						setItem: (k: string, v: string) => storage.set(k, v),
					},
					setInterval: (fn: () => void) => {
						intervals.push(fn);
						return intervals.length;
					},
					document: {
						documentElement: docEl,
						getElementById: (id: string) => byId.get(id) ?? null,
						createElement: (tag: string) => new FakeElement(tag),
						createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
						querySelector: (sel: string) => root.querySelector(sel),
						querySelectorAll: (sel: string) => root.querySelectorAll(sel),
					},
					setTimeout,
					clearTimeout,
					fetch: async (url: string) => {
						fetchedUrls.push(url);
						const res = await invokeUi(handler, url);
						return {
							ok: res.status >= 200 && res.status < 300,
							status: res.status,
							json: async () => JSON.parse(res.body),
						};
					},
					EventSource: class FakeEventSource {
						listeners = new Map<string, (() => void)[]>();
						onopen?: () => void;
						onerror?: () => void;
						constructor(_url: string) {
							sseInstance = this;
						}
						addEventListener(type: string, fn: () => void) {
							const arr = this.listeners.get(type) ?? [];
							arr.push(fn);
							this.listeners.set(type, arr);
						}
					},
				};
				sandbox.window = sandbox;

				vm.runInNewContext(jsRes.body, sandbox);
				// Allow initial async loadSnapshot() to settle
				await new Promise((r) => setTimeout(r, 30));

				expect(consoleErrors).toEqual([]);
				expect(sandbox.__xss).toBeUndefined();
				expect(byId.get("backend-badge")!.textContent).toBe("sqlite");
				expect(byId.get("roster-count")!.textContent).toBe("2");
				expect(byId.get("roster-list")!.textContent).toContain("building auth");
				expect(byId.get("roster-list")!.textContent).toContain("reviewing PR");
				expect(byId.get("mobile-roster-list")!.textContent).toContain("building auth");
				expect(byId.get("channel-list")!.textContent).toContain("#auth/api");
				expect(byId.get("channel-list")!.textContent).toContain("#dev");
				expect(byId.get("message-list")!.textContent).toContain("<script>window.__xss=1</script>");
				expect(byId.get("message-list")!.textContent).toContain("ack 2");
				expect(byId.get("message-list")!.textContent).toContain("eyes 1");
				expect(byId.get("scheduled-count")!.textContent).toBe("1");
				// Read-only mode hides supervisor composer
				expect(byId.get("steer-dock")!.classList.contains("hidden")).toBe(true);

				// 4 disjoint task buckets rendered
				const taskCols = byId.get("task-board")!.childNodes;
				expect(taskCols).toHaveLength(4);
				expect(taskCols.map((c) => c.childNodes[0]!.textContent)).toEqual([
					"Ready (1)",
					"Claimed (1)",
					"Blocked (1)",
					"Completed / Failed / Cancelled (1)",
				]);
				// Live lease timer updates cleanly on interval tick
				const leaseTimers = byId.get("task-board")!.querySelectorAll(".lease-timer");
				expect(leaseTimers).toHaveLength(1);
				expect(leaseTimers[0]!.textContent).toMatch(/left$/);
				for (const tick of intervals) tick();
				expect(leaseTimers[0]!.textContent).toMatch(/left$/);

				// Open thread drawer by clicking the "View thread" button for the 3-message thread
				const threadBtns = byId.get("message-list")!.querySelectorAll(".btn-link");
				const targetBtn = threadBtns.find((b) => b.textContent.includes(`#${m1.id}`));
				expect(targetBtn).toBeDefined();
				targetBtn!.dispatch("click");
				await new Promise((r) => setTimeout(r, 30));
				expect(byId.get("thread-drawer")!.classList.contains("hidden")).toBe(false);
				expect(byId.get("thread-messages")!.childNodes).toHaveLength(3);

				// Apply filter, trigger SSE `changed`, verify active filter query params are preserved!
				byId.get("filter-channel")!.value = "auth";
				byId.get("filter-label")!.value = "kind=bug";
				byId.get("filter-search")!.value = "xss";
				byId.get("filter-form")!.dispatch("submit", { preventDefault() {} });
				await new Promise((r) => setTimeout(r, 30));
				expect(byId.get("message-list")!.childNodes).toHaveLength(1);

				fetchedUrls.length = 0;
				sseInstance!.onopen?.();
				expect(byId.get("conn-host")!.textContent).toBe("live");
				expect(byId.get("sse-dot")!.classList.contains("status-live")).toBe(true);
				for (const fn of sseInstance!.listeners.get("changed") ?? []) fn();
				await new Promise((r) => setTimeout(r, 30));
				expect(fetchedUrls.some((u) => u.includes("channel=auth") && u.includes("label=kind%3Dbug") && u.includes("search=xss"))).toBe(true);

				// Theme toggle works via CSS class (no inline style)
				byId.get("theme-toggle")!.dispatch("click");
				expect(docEl.classList.contains("light")).toBe(true);
				expect(consoleErrors).toEqual([]);
			} finally {
				handler.close();
			}
		} finally {
			await store.close();
		}
	});

	test("serves snapshots on Markdown backend and generates valid Postgres listMessages SQL", async () => {
		const dir = makeTempDir("peer-bus-ui-md-");
		const md = new MarkdownBusStore(join(dir, "bus.md"));
		try {
			await md.migrate();
			const host = localHost();
			const omp = { id: "omp-md", name: "md@h#1", host, agent: "omp", pid: process.pid };
			await md.heartbeat(omp, { status: "idle", label: "md test" });
			await md.send(omp, "#dev/ui", "note", "hello md", { labels: { env: "local" } });

			const handler = createUiHandler(md, { host: "127.0.0.1" });
			try {
				const res = await invokeUi(handler, "/api/snapshot?channel=dev&label=env%3Dlocal&search=hello");
				expect(res.status).toBe(200);
				const snap = JSON.parse(res.body) as { backend: string; messages: { text: string }[] };
				expect(snap.backend).toBe("md");
				expect(snap.messages.map((m) => m.text)).toEqual(["hello md"]);
			} finally {
				handler.close();
			}
		} finally {
			await md.close();
		}

		// Postgres mock verifies listMessages SQL + channel/label/search filtering
		const queries: { sql: string; params: unknown[] }[] = [];
		const mockClient: DbClient = {
			async unsafe<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
				queries.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
				return [
					{
						id: 1,
						ts: "2026-01-01T00:00:00.000Z",
						from_id: "s1",
						from_name: "app@h#1",
						to_id: null,
						kind: "note",
						text: "db timeout on auth",
						reply_to: null,
						channel: "auth/api",
						thread_id: 1,
						labels: { sev: "p0" },
						meta: null,
					},
					{
						id: 2,
						ts: "2026-01-01T00:01:00.000Z",
						from_id: "s1",
						from_name: "app@h#1",
						to_id: null,
						kind: "note",
						text: "unrelated dev note",
						reply_to: null,
						channel: "dev",
						thread_id: 2,
						labels: null,
						meta: null,
					},
				] as T[];
			},
			async close() {},
		};
		const pg = new PostgresBusStore("postgres://mock/test", undefined, mockClient);
		const pgRows = await pg.listMessages(25, { channel: "auth", labels: { sev: "p0" }, search: "timeout" });
		expect(queries[0]!.sql).toContain("from bus.messages");
		expect(pgRows.map((r) => r.id)).toEqual([1]);
	});

	test("GET /api/attachment/:msgId/:idx serves raster PNG inline, forces download on SVG/HTML, and rejects invalid blob_ref", async () => {
		const dir = makeTempDir("peer-bus-ui-att-");
		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
		const pngFile = join(dir, "pic.png");
		writeFileSync(pngFile, pngBytes);

		const atts = prepareAttachments([
			{ path: pngFile },
			{ text: "<svg onload=alert(1)></svg>", name: "xss.svg", mime: "image/svg+xml" },
			{ text: "<html><script>alert(1)</script></html>", name: "page.html", mime: "text/html" },
		]);

		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		try {
			await store.migrate();
			const omp = { id: "omp-att", name: "app@h#1", host: localHost(), agent: "omp", pid: process.pid };
			const msg = await store.send(omp, "#dev", "note", "with files", { attachments: atts });

			const handler = createUiHandler(store, { host: "127.0.0.1" });
			try {
				// PNG -> inline + nosniff
				const pngRes = await invokeUi(handler, `/api/attachment/${msg.id}/0`);
				expect(pngRes.status).toBe(200);
				expect(pngRes.headers["content-type"]).toBe("image/png");
				expect(pngRes.headers["content-disposition"]).toContain("inline");
				expect(pngRes.headers["x-content-type-options"]).toBe("nosniff");
				expect(pngRes.bodyBuffer.equals(pngBytes)).toBe(true);

				// SVG -> FORCED attachment download + nosniff (never inline!)
				const svgRes = await invokeUi(handler, `/api/attachment/${msg.id}/1`);
				expect(svgRes.status).toBe(200);
				expect(svgRes.headers["content-disposition"]).toBe('attachment; filename="xss.svg"');
				expect(svgRes.headers["x-content-type-options"]).toBe("nosniff");

				// HTML -> FORCED attachment download + nosniff (never inline!)
				const htmlRes = await invokeUi(handler, `/api/attachment/${msg.id}/2`);
				expect(htmlRes.status).toBe(200);
				expect(htmlRes.headers["content-disposition"]).toBe('attachment; filename="page.html"');
				expect(htmlRes.headers["x-content-type-options"]).toBe("nosniff");

				// Invalid index / missing -> 400 / 404
				expect((await invokeUi(handler, `/api/attachment/${msg.id}/9`)).status).toBe(404);
				expect((await invokeUi(handler, `/api/attachment/bad/0`)).status).toBe(400);
			} finally {
				handler.close();
			}
		} finally {
			await store.close();
		}

		// Markdown tampered non-hex blob_ref (path traversal attempt) MUST be rejected with 400
		const md = new MarkdownBusStore(join(dir, "tamper.md"));
		try {
			await md.migrate();
			const omp = { id: "omp-t", name: "app@h#t", host: localHost(), agent: "omp", pid: process.pid };
			const msg = await md.send(omp, "#dev", "note", "tamper test", { attachments: [atts[0]!] });
			const raw = readFileSync(md.messagesFile, "utf8");
			writeFileSync(
				md.messagesFile,
				raw.replace(/"blob_ref":"[0-9a-f]{64}"/, '"blob_ref":"../../etc/passwd"'),
				"utf8",
			);
			const mdHandler = createUiHandler(md, { host: "127.0.0.1" });
			try {
				const badRes = await invokeUi(mdHandler, `/api/attachment/${msg.id}/0`);
				expect(badRes.status).toBe(400);
			} finally {
				mdHandler.close();
			}
		} finally {
			await md.close();
		}
	});

	test.skipIf(!existsSync(DIST_BUS_BIN))("built dist/bus.js ui enforces loopback guard, runs standalone under Node, and shuts down on SIGTERM", async () => {
		const dir = makeTempDir("peer-bus-dist-ui-");
		const dbPath = join(dir, "bus.sqlite");

		// Refuses non-loopback host without --allow-remote
		const refused = spawnSync(
			process.execPath,
			[DIST_BUS_BIN, "ui", "--host", "0.0.0.0", "--port", "0", "--backend", "sqlite", "--path", dbPath],
			{ encoding: "utf8" },
		);
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain("--allow-remote");

		// Starts on loopback port 0 and exits cleanly on SIGTERM
		const child = spawn(process.execPath, [DIST_BUS_BIN, "ui", "--port", "0", "--backend", "sqlite", "--path", dbPath], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		try {
			const port = await new Promise<number>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`timed out starting dist ui: ${out}`)), 5000);
				child.stdout.on("data", (chunk: Buffer) => {
					out += chunk.toString();
					const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
					if (match) {
						clearTimeout(timer);
						resolve(Number(match[1]));
					}
				});
				child.once("exit", (code) => {
					clearTimeout(timer);
					reject(new Error(`dist ui exited early (${code}): ${out}`));
				});
			});
			expect(port).toBeGreaterThan(0);
		} finally {
			child.kill("SIGTERM");
			const exitCode = await new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
			expect(exitCode).toBe(0);
		}
	});

	test("snapshot exposes waiting_human effective_state & approval prompt while UI HTML/JS keep 4 disjoint task columns", async () => {
		const dir = makeTempDir("peer-bus-ui-appr-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();
		const handler = createUiHandler(store);
		try {
			const w = { id: "ui-w", name: "worker@h#1", host: "h", agent: "agy" };
			await store.heartbeat(w, { status: "working" });
			const t = await store.createTask(w, { title: "Destructive drop" });
			const c = await store.claimTask(w, { id: t.id });
			await store.holdTask(t.id, c!.epoch, w, "Drop legacy_sessions?");

			const snapRes = await invokeUi(handler, "/api/snapshot");
			expect(snapRes.status).toBe(200);
			const snap = JSON.parse(snapRes.body) as {
				tasks: Array<{ id: number; effective_state: string; meta: { approval?: { prompt?: string } } }>;
			};
			expect(snap.tasks).toHaveLength(1);
			expect(snap.tasks[0]!.effective_state).toBe("waiting_human");
			expect(snap.tasks[0]!.meta.approval?.prompt).toBe("Drop legacy_sessions?");

			const html = await invokeUi(handler, "/");
			expect(html.body).toContain('id="approval-strip"');
			const js = await invokeUi(handler, "/app.js");
			expect(js.body).toContain("Awaiting Human Approval");
			expect(js.body).toContain("state-waiting_human");
		} finally {
			handler.close();
			await store.close();
		}
	});

	test("--supervisor refuses unauthenticated remote bind and enforces Tailscale, token cookie, CSRF, and 64KB limits", async () => {
		const dir = makeTempDir("peer-bus-ui-sec-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();
		try {
			// Refuses --supervisor on non-loopback host without --token or --trust-tailscale
			await expect(
				startUiServer(store, { host: "0.0.0.0", port: 0, allowRemote: true, supervisor: true }),
			).rejects.toThrow(/without --token or --trust-tailscale/);

			// Tailscale mode: accepts *.ts.net Host, requires loopback socket + Tailscale-User-Login + allowUsers
			const tsHandler = createUiHandler(store, {
				host: "127.0.0.1",
				supervisor: true,
				trustTailscale: true,
				allowUsers: ["dan@example.com"],
			});
			try {
				const badHost = await invokeUi(tsHandler, "/api/snapshot", {
					headers: { Host: "evil.example", "Tailscale-User-Login": "dan@example.com" },
				});
				expect(badHost.status).toBe(403);

				const missingUser = await invokeUi(tsHandler, "/api/snapshot", {
					headers: { Host: "hades.tailnet.ts.net" },
				});
				expect(missingUser.status).toBe(401);

				const wrongUser = await invokeUi(tsHandler, "/api/snapshot", {
					headers: { Host: "hades.tailnet.ts.net", "Tailscale-User-Login": "other@example.com" },
				});
				expect(wrongUser.status).toBe(403);

				// Spoofed Tailscale header from non-loopback socket MUST be rejected
				const spoofed = await invokeUi(tsHandler, "/api/snapshot", {
					headers: { Host: "hades.tailnet.ts.net", "Tailscale-User-Login": "dan@example.com" },
					remoteAddress: "192.168.1.50",
				});
				expect(spoofed.status).toBe(401);

				// Valid Tailscale Serve loopback request succeeds and exposes actor + tailscale_host
				const okTs = await invokeUi(tsHandler, "/api/snapshot", {
					headers: { Host: "hades.tailnet.ts.net", "Tailscale-User-Login": "Dan@Example.com" },
					remoteAddress: "127.0.0.1",
				});
				expect(okTs.status).toBe(200);
				const tsSnap = JSON.parse(okTs.body) as {
					supervisor: boolean;
					actor: { name: string; via: string };
					tailscale_host: string;
				};
				expect(tsSnap.supervisor).toBe(true);
				expect(tsSnap.actor.name).toBe("Dan@Example.com");
				expect(tsSnap.actor.via).toBe("tailscale");
				expect(tsSnap.tailscale_host).toBe("hades.tailnet.ts.net");
			} finally {
				tsHandler.close();
			}

			// Token mode: static shell allowed, /api/* requires Bearer or HttpOnly cookie, CSRF + body cap enforced
			const tokenHandler = createUiHandler(store, {
				host: "127.0.0.1",
				supervisor: true,
				token: "s3cr3t-test-token",
			});
			try {
				expect((await invokeUi(tokenHandler, "/")).status).toBe(200);
				expect((await invokeUi(tokenHandler, "/api/snapshot")).status).toBe(401);

				// Bearer auth works
				const bearerOk = await invokeUi(tokenHandler, "/api/snapshot", {
					headers: { Authorization: "Bearer s3cr3t-test-token" },
				});
				expect(bearerOk.status).toBe(200);

				// Bad token -> 401
				const badAuth = await invokeUi(tokenHandler, "/api/auth", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token: "wrong" }),
				});
				expect(badAuth.status).toBe(401);

				// Good token -> sets HttpOnly; SameSite=Strict; Secure (with X-Forwarded-Proto: https)
				const login = await invokeUi(tokenHandler, "/api/auth", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Forwarded-Proto": "https",
					},
					body: JSON.stringify({ token: "s3cr3t-test-token" }),
				});
				expect(login.status).toBe(200);
				const setCookie = login.headers["set-cookie"] ?? "";
				expect(setCookie).toContain("peer_bus_ui_session=");
				expect(setCookie).toContain("HttpOnly");
				expect(setCookie).toContain("SameSite=Strict");
				expect(setCookie).toContain("Secure");
				const cookiePair = setCookie.split(";")[0]!;

				// Cookie authenticates GET /api/snapshot
				const cookieOk = await invokeUi(tokenHandler, "/api/snapshot", {
					headers: { Cookie: cookiePair },
				});
				expect(cookieOk.status).toBe(200);

				// CSRF checks: cross-site Sec-Fetch-Site -> 403
				const crossSite = await invokeUi(tokenHandler, "/api/send", {
					method: "POST",
					headers: {
						Cookie: cookiePair,
						"Content-Type": "application/json",
						"Sec-Fetch-Site": "cross-site",
					},
					body: JSON.stringify({ to: "all", text: "nope" }),
				});
				expect(crossSite.status).toBe(403);

				// CSRF checks: mismatched Origin -> 403
				const badOrigin = await invokeUi(tokenHandler, "/api/send", {
					method: "POST",
					headers: {
						Cookie: cookiePair,
						"Content-Type": "application/json",
						Origin: "http://evil.example",
					},
					body: JSON.stringify({ to: "all", text: "nope" }),
				});
				expect(badOrigin.status).toBe(403);

				// Non-JSON Content-Type -> 415
				const badCt = await invokeUi(tokenHandler, "/api/send", {
					method: "POST",
					headers: {
						Cookie: cookiePair,
						"Content-Type": "application/x-www-form-urlencoded",
					},
					body: "to=all&text=form",
				});
				expect(badCt.status).toBe(415);

				// Oversized JSON body (> 64 KB) -> 413
				const huge = await invokeUi(tokenHandler, "/api/send", {
					method: "POST",
					headers: {
						Cookie: cookiePair,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ to: "all", text: "x".repeat(70_000) }),
				});
				expect(huge.status).toBe(413);

				// Logout clears cookie
				const logout = await invokeUi(tokenHandler, "/api/logout", {
					method: "POST",
					headers: { Cookie: cookiePair, "Content-Type": "application/json" },
					body: "{}",
				});
				expect(logout.status).toBe(200);
				expect(logout.headers["set-cookie"]).toContain("Max-Age=0");
			} finally {
				tokenHandler.close();
			}
		} finally {
			await store.close();
		}
	});

	for (const backend of ["sqlite", "md"] as const) {
		test(`--supervisor POST write routes (send, tasks, approve+wake, reject, release, schedule, react, events/recent) work on ${backend}`, async () => {
			const dir = makeTempDir(`peer-bus-ui-sup-${backend}-`);
			const store = backend === "sqlite" ? new SqliteBusStore(join(dir, "bus.sqlite")) : new MarkdownBusStore(dir);
			await store.migrate();
			const worker = { id: "worker-1", name: "earwig@h#1111", host: "h", agent: "omp", cwd: "/tmp/earwig" };
			await store.heartbeat(worker, { status: "working", label: "Unified Earwig mockups" });

			const handler = createUiHandler(store, {
				host: "127.0.0.1",
				supervisor: true,
				allowUnauthenticatedLocal: true,
				pollIntervalMs: 80,
			});
			const jsonHeaders = {
				"Content-Type": "application/json",
				Origin: "http://127.0.0.1:4173",
				"Sec-Fetch-Site": "same-origin",
			};
			try {
				// 1. POST /api/send
				const sendRes = await invokeUi(handler, "/api/send", {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ to: worker.id, kind: "steer", text: "Tighten mobile header", channel: "earwig" }),
				});
				expect(sendRes.status).toBe(201);
				const sendJson = JSON.parse(sendRes.body) as { ok: boolean; id: number };
				expect(sendJson.ok).toBe(true);
				expect(sendJson.id).toBeGreaterThan(0);

				// 2. POST /api/react (add & remove)
				const reactAdd = await invokeUi(handler, "/api/react", {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ messageId: sendJson.id, reaction: "ack" }),
				});
				expect(reactAdd.status).toBe(200);
				const rxMap1 = await store.listReactions([sendJson.id]);
				expect(rxMap1[sendJson.id]?.some((r) => r.reaction === "ack")).toBe(true);

				const reactDel = await invokeUi(handler, "/api/react", {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ messageId: sendJson.id, reaction: "ack", remove: true }),
				});
				expect(reactDel.status).toBe(200);
				const rxMap2 = await store.listReactions([sendJson.id]);
				expect(rxMap2[sendJson.id] ?? []).toHaveLength(0);

				// 3. POST /api/tasks
				const taskRes = await invokeUi(handler, "/api/tasks", {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ title: "Build prototype", channel: "earwig", body: "Local only" }),
				});
				expect(taskRes.status).toBe(201);
				const t1 = (JSON.parse(taskRes.body) as { task: { id: number; epoch: number } }).task;

				// Claim & hold as worker, then POST /api/tasks/:id/approve + verify wakeup steer delivered
				const claimed = await store.claimTask(worker, { id: t1.id });
				const held = await store.holdTask(t1.id, claimed!.epoch, worker, "Ready to build prototype?");
				expect(held.status).toBe("waiting_human");

				const appRes = await invokeUi(handler, `/api/tasks/${t1.id}/approve`, {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ note: "go ahead" }),
				});
				expect(appRes.status).toBe(200);
				const appJson = JSON.parse(appRes.body) as {
					task: { status: string; epoch: number };
					notified_message_id: number | null;
				};
				expect(appJson.task.status).toBe("claimed");
				expect(appJson.task.epoch).toBe(held.epoch + 1);
				expect(appJson.notified_message_id).toBeGreaterThan(0);

				// 4. POST /api/tasks/:id/release releases claimed task back to open
				const relRes = await invokeUi(handler, `/api/tasks/${t1.id}/release`, {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ epoch: appJson.task.epoch }),
				});
				expect(relRes.status).toBe(200);
				expect((JSON.parse(relRes.body) as { task: { status: string } }).task.status).toBe("open");

				// 5. POST /api/tasks/:id/reject (reopen: true -> open, then reopen: false -> failed)
				const c2 = await store.claimTask(worker, { id: t1.id });
				await store.holdTask(t1.id, c2!.epoch, worker, "Second gate?");
				const rejReopen = await invokeUi(handler, `/api/tasks/${t1.id}/reject`, {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ reopen: true, note: "revise first" }),
				});
				expect(rejReopen.status).toBe(200);
				expect((JSON.parse(rejReopen.body) as { task: { status: string } }).task.status).toBe("open");

				const c3 = await store.claimTask(worker, { id: t1.id });
				await store.holdTask(t1.id, c3!.epoch, worker, "Final gate?");
				const rejFail = await invokeUi(handler, `/api/tasks/${t1.id}/reject`, {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ reopen: false, note: "cancel scope" }),
				});
				expect(rejFail.status).toBe(200);
				expect((JSON.parse(rejFail.body) as { task: { status: string } }).task.status).toBe("failed");

				// 6. POST /api/schedule + POST /api/scheduled/:id/cancel
				const schedRes = await invokeUi(handler, "/api/schedule", {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ to: "#earwig", kind: "note", text: "Check build", deliverInSeconds: 600 }),
				});
				expect(schedRes.status).toBe(201);
				const schedId = (JSON.parse(schedRes.body) as { scheduled: { id: number } }).scheduled.id;
				const cancelSched = await invokeUi(handler, `/api/scheduled/${schedId}/cancel`, {
					method: "POST",
					headers: jsonHeaders,
					body: "{}",
				});
				expect(cancelSched.status).toBe(200);
				expect((JSON.parse(cancelSched.body) as { scheduled: { status: string } }).scheduled.status).toBe("cancelled");

				// 7. GET /api/events/recent returns recorded bus.events
				const evRes = await invokeUi(handler, "/api/events/recent?since=0&limit=50");
				expect(evRes.status).toBe(200);
				const evJson = JSON.parse(evRes.body) as { latest_seq: number; events: { type: string }[] };
				expect(evJson.latest_seq).toBeGreaterThan(0);
				expect(evJson.events.some((e) => e.type === "task.approved")).toBe(true);
				expect(evJson.events.some((e) => e.type === "task.released")).toBe(true);
			} finally {
				handler.close();
				await store.close();
			}
		});
	}

	test("Waiting on you excludes agent-to-agent & dead asks, shows human asks with from→to, and renders short model + activity", async () => {
		const dir = makeTempDir();
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();

		const liveA = {
			id: "live-a",
			name: "earwig@Hades#khgt",
			host: "Hades",
			agent: "omp",
			cwd: "/Users/dan/code/earwig",
			model: "sparks/DeepSeek-V4.1-Flash-1017-TP3",
		};
		const liveB = {
			id: "live-b",
			name: "earwig@Hades#bhj6",
			host: "Hades",
			agent: "omp",
			cwd: "/Users/dan/code/earwig",
			model: "openai-codex/gpt-6-astra",
		};
		await store.heartbeat(liveA, {
			status: "working",
			label: "Unified Earwig app: local PM plan",
			activity: "Verifying navigation shell",
		});
		await store.heartbeat(liveB, { status: "idle", label: "Unified Earwig app: local PM plan" });

		// 1. Direct agent-to-agent ask (MUST NOT appear in Waiting on you)
		await store.send(liveA, liveB.id, "ask", "Status now: have you begun file edits?", { channel: "unified-j05-p2" });
		// 2. Broadcast ask from an exited/dead session (MUST NOT appear in Waiting on you)
		await store.send({ id: "exited-worker", name: "earwig@Hades#dead" }, "all", "ask", "Old dead broadcast ask");
		// 3. Human-labeled ask (MUST appear in Waiting on you)
		await store.send(liveA, liveB.id, "ask", "Need human sign-off on v2 webhook cutover", {
			labels: { needs_human: "true" },
		});
		// 4. Unchanneled broadcast ask from a live session (MUST appear in Waiting on you)
		await store.send(liveB, "all", "ask", "Which API base URL should staging use?");

		const handler = createUiHandler(store, {
			host: "127.0.0.1",
			port: 4173,
			supervisor: true,
			allowUnauthenticatedLocal: true,
		});
		try {
			const htmlRes = await invokeUi(handler, "/");
			const jsRes = await invokeUi(handler, "/app.js");
			const byId = new Map<string, FakeElement>();
			const root = new FakeElement("body");
			for (const m of htmlRes.body.matchAll(/id="([a-z0-9-]+)"/gi)) {
				const id = m[1]!;
				if (!byId.has(id)) {
					const el = new FakeElement("div", id);
					byId.set(id, el);
					root.appendChild(el);
				}
			}
			const consoleErrors: unknown[] = [];
			const docEl = new FakeElement("html");
			const sandbox: Record<string, unknown> = {
				URLSearchParams,
				Date,
				Math,
				Map,
				Set,
				Array,
				Object,
				String,
				Number,
				RegExp,
				JSON,
				encodeURIComponent,
				console: { error: (...a: unknown[]) => consoleErrors.push(a), warn: () => {}, log: () => {} },
				localStorage: { getItem: () => null, setItem: () => {} },
				setInterval: () => 1,
				setTimeout,
				clearTimeout,
				document: {
					documentElement: docEl,
					getElementById: (id: string) => byId.get(id) ?? null,
					createElement: (tag: string) => new FakeElement(tag),
					createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
					querySelector: (sel: string) => root.querySelector(sel),
					querySelectorAll: (sel: string) => root.querySelectorAll(sel),
				},
				fetch: async (url: string) => {
					const res = await invokeUi(handler, url);
					return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => JSON.parse(res.body) };
				},
				EventSource: class {
					addEventListener() {}
				},
			};
			sandbox.window = sandbox;
			vm.runInNewContext(jsRes.body, sandbox);
			await new Promise((r) => setTimeout(r, 30));

			expect(consoleErrors).toEqual([]);
			// Only the 2 human/live-broadcast asks appear in Waiting on you — NOT the agent-to-agent or dead-session asks
			const asksText = byId.get("inbox-asks")!.textContent;
			expect(byId.get("nav-inbox-count")!.textContent).toBe("2");
			expect(asksText).toContain("Need human sign-off on v2 webhook cutover");
			expect(asksText).toContain("Which API base URL should staging use?");
			expect(asksText).toContain("→ all");
			expect(asksText).not.toContain("Status now: have you begun file edits?");
			expect(asksText).not.toContain("Old dead broadcast ask");

			// Roster renders short model names and distinct activity subtitle alongside shared label
			const rosterText = byId.get("roster-list")!.textContent;
			expect(rosterText).toContain("DeepSeek-V4.1-Flash");
			expect(rosterText).toContain("gpt-6-astra");
			expect(rosterText).toContain("Verifying navigation shell");
		} finally {
			handler.close();
			await store.close();
		}
	});

	test("FakeDOM nests same-PID subagents, keeps pid:null and cross-host independent, and quarantines >5m ghosts into Stale", async () => {
		const dir = makeTempDir();
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();

		const baseNow = Date.now();
		const mockSessions = [
			{
				id: "ghost-old",
				name: "earwig@Hades#bhj6",
				host: "Hades",
				agent: "omp",
				cwd: "/Users/dan/code/earwig",
				model: "sparks/DeepSeek-V4.1-Flash-1017-TP3",
				label: "Yesterday ghost",
				activity: null,
				status: "working",
				pid: 15095,
				version: "1.5.1",
				started_at: new Date(baseNow - 96_000_000).toISOString(),
				last_seen: new Date(baseNow - 96_000_000).toISOString(),
				age_seconds: 96_000,
			},
			{
				id: "live-parent",
				name: "earwig@Hades#khgt",
				host: "Hades",
				agent: "omp",
				cwd: "/Users/dan/code/earwig",
				model: "openai-codex/gpt-6-astra",
				label: "Earwig parent",
				activity: "hows it going",
				status: "idle",
				pid: 15095,
				version: "1.5.1",
				started_at: new Date(baseNow - 7_200_000).toISOString(),
				last_seen: new Date(baseNow - 10_000).toISOString(),
				age_seconds: 10,
			},
			{
				id: "live-sub",
				name: "earwig@Hades#fua4",
				host: "Hades",
				agent: "omp",
				cwd: "/Users/dan/code/earwig",
				model: "openai-codex/gpt-5.6-luna",
				label: "Earwig child worker",
				activity: null,
				status: "working",
				pid: 15095,
				version: "1.5.1",
				started_at: new Date(baseNow - 600_000).toISOString(),
				last_seen: new Date(baseNow - 10_000).toISOString(),
				age_seconds: 10,
			},
			{
				id: "remote-same-pid",
				name: "earwig@spark1#rem1",
				host: "spark1",
				agent: "omp",
				cwd: "/Users/dan/code/earwig",
				model: "gpt-5.4",
				label: "Spark1 independent",
				activity: null,
				status: "idle",
				pid: 15095,
				version: "1.5.1",
				started_at: new Date(baseNow - 300_000).toISOString(),
				last_seen: new Date(baseNow - 10_000).toISOString(),
				age_seconds: 10,
			},
			{
				id: "null-a",
				name: "code@Hades#n1",
				host: "Hades",
				agent: "agy",
				cwd: "/Users/dan/code",
				model: "gemini-4-neon-high",
				label: "Null pid A",
				activity: null,
				status: "idle",
				pid: null,
				version: "1.5.1",
				started_at: new Date(baseNow - 200_000).toISOString(),
				last_seen: new Date(baseNow - 5_000).toISOString(),
				age_seconds: 5,
			},
			{
				id: "null-b",
				name: "code@Hades#n2",
				host: "Hades",
				agent: "agy",
				cwd: "/Users/dan/code",
				model: "gemini-4-neon-high",
				label: "Null pid B",
				activity: null,
				status: "idle",
				pid: null,
				version: "1.5.1",
				started_at: new Date(baseNow - 100_000).toISOString(),
				last_seen: new Date(baseNow - 5_000).toISOString(),
				age_seconds: 5,
			},
		];

		const handler = createUiHandler(store, {
			host: "127.0.0.1",
			port: 4173,
			supervisor: true,
			allowUnauthenticatedLocal: true,
		});
		try {
			const htmlRes = await invokeUi(handler, "/");
			const jsRes = await invokeUi(handler, "/app.js");
			const byId = new Map<string, FakeElement>();
			const root = new FakeElement("body");
			for (const m of htmlRes.body.matchAll(/id="([a-z0-9-]+)"/gi)) {
				const id = m[1]!;
				if (!byId.has(id)) {
					const el = new FakeElement("div", id);
					byId.set(id, el);
					root.appendChild(el);
				}
			}
			const consoleErrors: unknown[] = [];
			const sandbox: Record<string, unknown> = {
				URLSearchParams,
				Date,
				Math,
				Map,
				Set,
				Array,
				Object,
				String,
				Number,
				RegExp,
				JSON,
				encodeURIComponent,
				console: { error: (...a: unknown[]) => consoleErrors.push(a), warn: () => {}, log: () => {} },
				localStorage: { getItem: () => null, setItem: () => {} },
				setInterval: () => 1,
				setTimeout,
				clearTimeout,
				document: {
					documentElement: new FakeElement("html"),
					getElementById: (id: string) => byId.get(id) ?? null,
					createElement: (tag: string) => new FakeElement(tag),
					createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
					querySelector: (sel: string) => root.querySelector(sel),
					querySelectorAll: (sel: string) => root.querySelectorAll(sel),
				},
				fetch: async () => ({
					ok: true,
					status: 200,
					json: async () => ({
						backend: "sqlite",
						supervisor: true,
						actor: { id: "supervisor:Hades", name: "supervisor@Hades" },
						sessions: mockSessions,
						channels: [],
						messages: [],
						reactions: {},
						tasks: [],
						scheduled: [],
						events: [],
						latest_event_seq: 1,
					}),
				}),
				EventSource: class {
					addEventListener() {}
				},
			};
			sandbox.window = sandbox;
			vm.runInNewContext(jsRes.body, sandbox);
			await new Promise((r) => setTimeout(r, 30));

			expect(consoleErrors).toEqual([]);
			// Live count excludes the 96,000s ghost (5 live, 1 stale)
			expect(byId.get("roster-count")!.textContent).toBe("5");
			expect(byId.get("inbox-apps-meta")!.textContent).toBe("5 live · 1 stale");

			const roster = byId.get("roster-list")!;
			const groups = roster.childNodes;
			// Working, Idle, Stale (>5m)
			expect(groups.map((g) => g.dataset.statusGroup)).toEqual(["working", "idle", "stale"]);
			expect(groups[0]!.textContent).toContain("Earwig parent");
			expect(groups[0]!.textContent).toContain("1 subagent");
			expect(groups[0]!.textContent).toContain("Earwig child worker");
			expect(groups[0]!.textContent).not.toContain("Yesterday ghost");
			expect(groups[1]!.textContent).toContain("Spark1 independent");
			expect(groups[1]!.textContent).toContain("Null pid A");
			expect(groups[1]!.textContent).toContain("Null pid B");
			expect(groups[2]!.textContent).toContain("Yesterday ghost");
			expect(roster.querySelectorAll(".subagent-tree")).toHaveLength(1);
		} finally {
			handler.close();
			await store.close();
		}
	});

	test("GET /api/sessions/:id/transcript reads local omp/agy/claude JSONL tails safely and blocks traversal/remote/unauth", async () => {
		const dir = makeTempDir();
		const fakeHome = join(dir, "home");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();

		const host = localHost();
		// Seed omp transcript
		const ompDir = join(fakeHome, ".omp", "agent", "sessions", "-Users-dan-code");
		mkdirSync(ompDir, { recursive: true });
		writeFileSync(
			join(ompDir, "2026-12-12T00-03-21-545Z_omp-sess-1234.jsonl"),
			[
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-12T00:05:00.000Z",
					message: { role: "user", content: "Wire hosted Route 1 into omp" },
				}),
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-12T00:06:00.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "SECRET_INTERNAL_THINKING_SHOULD_NEVER_LEAK" },
							{ type: "toolCall", name: "edit_file" },
							{ type: "text", text: "Wired Route 1 into omp config and verified all 12 tests pass." },
						],
					},
				}),
				JSON.stringify({
					type: "message",
					timestamp: "2026-12-12T00:06:05.000Z",
					message: { role: "toolResult", content: [{ type: "text", text: "RAW_TOOL_STDOUT_SHOULD_SKIP" }] },
				}),
			].join("\n") + "\n",
			"utf8",
		);

		// Seed agy transcript
		const agyConv = "3f28f969-9358-4790-89c9-63722bcb1095";
		const agyDir = join(fakeHome, ".gemini", "antigravity-cli", "brain", agyConv, ".system_generated", "logs");
		mkdirSync(agyDir, { recursive: true });
		writeFileSync(
			join(agyDir, "transcript.jsonl"),
			[
				JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-12T10:00:00Z", content: "Check transcript support" }),
				JSON.stringify({
					type: "PLANNER_RESPONSE",
					created_at: "2026-12-12T10:00:05Z",
					thinking: "AGY_PRIVATE_THOUGHTS",
					content: "Implemented local transcript reader cleanly.",
				}),
			].join("\n") + "\n",
			"utf8",
		);

		// Seed claude transcript
		const claudeDir = join(fakeHome, ".claude", "projects", "-Users-dan-code");
		mkdirSync(claudeDir, { recursive: true });
		writeFileSync(
			join(claudeDir, "claude-sess-9999.jsonl"),
			[
				JSON.stringify({
					type: "user",
					timestamp: "2026-12-12T09:00:00Z",
					message: { role: "user", content: "Run migration dry-run" },
				}),
				JSON.stringify({
					type: "assistant",
					timestamp: "2026-12-12T09:01:00Z",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "CLAUDE_HIDDEN_THOUGHT" },
							{ type: "text", text: "Dry-run completed with 0 lock waits." },
						],
					},
				}),
			].join("\n") + "\n",
			"utf8",
		);

		await store.heartbeat(
			{ id: "omp-sess-1234", name: `code@${host}#yp4b`, host, agent: "omp", cwd: "/Users/dan/code", pid: process.pid },
			{ status: "idle", label: "Route 1 — hosted, wired into omp" },
		);
		await store.heartbeat(
			{ id: `agy:${agyConv}`, name: `code@${host}#3f28`, host, agent: "agy", cwd: "/Users/dan/code", pid: null },
			{ status: "working", label: "Supervisor UI" },
		);
		await store.heartbeat(
			{ id: "claude-sess-9999", name: `code@${host}#cl99`, host, agent: "claude", cwd: "/Users/dan/code", pid: null },
			{ status: "idle" },
		);
		await store.heartbeat(
			{ id: "remote-sess-7777", name: "earwig@spark1#rem7", host: "spark1", agent: "omp", cwd: "/Users/dan/code/earwig", pid: null },
			{ status: "idle" },
		);

		// Path traversal guard in readLocalSessionTranscript
		expect(
			readLocalSessionTranscript({ id: "../../etc/passwd", host, agent: "omp" }, { localHost: host, homeDir: fakeHome }),
		).toMatchObject({ available: false, reason: "invalid_id" });

		const handler = createUiHandler(store, {
			host: "127.0.0.1",
			port: 4173,
			supervisor: true,
			allowUnauthenticatedLocal: true,
			transcriptHomeDir: fakeHome,
		});
		try {
			// omp
			const ompRes = await invokeUi(handler, "/api/sessions/omp-sess-1234/transcript");
			expect(ompRes.status).toBe(200);
			const ompJson = JSON.parse(ompRes.body) as { available: boolean; harness: string; turns: { role: string; text: string }[] };
			expect(ompJson.available).toBe(true);
			expect(ompJson.harness).toBe("omp");
			expect(ompJson.turns).toHaveLength(2);
			expect(ompJson.turns[0]!.role).toBe("assistant");
			expect(ompJson.turns[0]!.text).toContain("Wired Route 1 into omp config");
			expect(ompRes.body).not.toContain("SECRET_INTERNAL_THINKING");
			expect(ompRes.body).not.toContain("RAW_TOOL_STDOUT_SHOULD_SKIP");

			// agy
			const agyRes = await invokeUi(handler, `/api/sessions/${encodeURIComponent(`agy:${agyConv}`)}/transcript`);
			expect(agyRes.status).toBe(200);
			const agyJson = JSON.parse(agyRes.body) as { available: boolean; harness: string; turns: { role: string; text: string }[] };
			expect(agyJson.available).toBe(true);
			expect(agyJson.harness).toBe("agy");
			expect(agyJson.turns[0]!.text).toContain("Implemented local transcript reader cleanly.");
			expect(agyRes.body).not.toContain("AGY_PRIVATE_THOUGHTS");

			// claude
			const clRes = await invokeUi(handler, "/api/sessions/claude-sess-9999/transcript");
			expect(clRes.status).toBe(200);
			const clJson = JSON.parse(clRes.body) as { available: boolean; harness: string; turns: { role: string; text: string }[] };
			expect(clJson.available).toBe(true);
			expect(clJson.harness).toBe("claude");
			expect(clJson.turns[0]!.text).toContain("Dry-run completed with 0 lock waits.");
			expect(clRes.body).not.toContain("CLAUDE_HIDDEN_THOUGHT");

			// remote host
			const remRes = await invokeUi(handler, "/api/sessions/remote-sess-7777/transcript");
			expect(remRes.status).toBe(200);
			expect(JSON.parse(remRes.body)).toMatchObject({ available: false, reason: "remote_host", host: "spark1" });

			// unknown session -> 404
			expect((await invokeUi(handler, "/api/sessions/does-not-exist/transcript")).status).toBe(404);
		} finally {
			handler.close();
		}

		// Token auth gates transcript endpoint too (401 when unauthenticated)
		const gated = createUiHandler(store, {
			host: "127.0.0.1",
			port: 4173,
			supervisor: true,
			token: "tr-secret",
			transcriptHomeDir: fakeHome,
		});
		try {
			expect((await invokeUi(gated, "/api/sessions/omp-sess-1234/transcript")).status).toBe(401);
			expect(
				(
					await invokeUi(gated, "/api/sessions/omp-sess-1234/transcript", {
						headers: { authorization: "Bearer tr-secret" },
					})
				).status,
			).toBe(200);
		} finally {
			gated.close();
			await store.close();
		}
	});

	test("exposes normalized nodes telemetry in /api/snapshot and gates drain/resume/cancel strictly to --supervisor mode", async () => {
		const dir = makeTempDir("peer-bus-ui-nodes-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();

		const worker = { id: "node:omarchy-2:9001:aa", name: "node@omarchy-2#aa", host: "omarchy-2", agent: "node" };
		await store.heartbeat(worker, {
			status: "working",
			label: "slots 1/4",
			meta: {
				role: "node",
				capabilities: ["linux", "x64", "rust", "codex"],
				node: {
					schema: "node/v1",
					slots_max: 4,
					slots_busy: 1,
					active_task_ids: [],
					cpu_count: 16,
					load_1m: 2.88,
					load_ratio: 0.18,
					mem_free_mb: 26624,
					mem_total_mb: 32768,
					platform: "linux",
					arch: "x64",
					distro: "omarchy",
					gpu: null,
					allow_modes: ["compute", "agent"],
					allow_agents: ["codex"],
					allow_repos: ["*"],
					max_load_ratio: 0.85,
					min_free_mem_mb: 1024,
					draining: false,
					auth_mode: "hmac",
				},
			},
		});
		const task = await store.createTask(worker, {
			title: "offload: cargo test",
			channel: "offload",
			labels: { kind: "offload", mode: "compute" },
		});
		await store.claimTask(worker, { id: task.id, leaseSeconds: 300 });

		// Read-only handler serves nodes snapshot but rejects drain/cancel POST with 405
		const ro = createUiHandler(store, { host: "127.0.0.1", supervisor: false });
		try {
			const snapRes = await invokeUi(ro, "/api/snapshot");
			expect(snapRes.status).toBe(200);
			const snap = JSON.parse(snapRes.body) as {
				nodes: Array<{ id: string; host: string; telemetry: { slots_max: number; load_ratio: number }; active_tasks: Array<{ id: number }> }>;
			};
			expect(snap.nodes).toHaveLength(1);
			expect(snap.nodes[0]!.host).toBe("omarchy-2");
			expect(snap.nodes[0]!.telemetry.slots_max).toBe(4);
			expect(snap.nodes[0]!.active_tasks.map((t) => t.id)).toEqual([task.id]);

			expect(
				(
					await invokeUi(ro, `/api/nodes/${encodeURIComponent(worker.id)}/drain`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: "{}",
					})
				).status,
			).toBe(405);
			expect(
				(
					await invokeUi(ro, `/api/tasks/${task.id}/cancel`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: "{}",
					})
				).status,
			).toBe(405);
		} finally {
			ro.close();
		}

		// Supervisor handler executes drain, resume, and cancel cleanly
		const sup = createUiHandler(store, { host: "127.0.0.1", supervisor: true, allowUnauthenticatedLocal: true });
		try {
			const drainRes = await invokeUi(sup, `/api/nodes/${encodeURIComponent(worker.id)}/drain`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(drainRes.status).toBe(200);
			const drainJson = JSON.parse(drainRes.body) as { ok: boolean; action: string; message_id: number };
			expect(drainJson.ok).toBe(true);
			expect(drainJson.action).toBe("drain");

			const ctrlMsg = await store.getMessage(drainJson.message_id);
			expect(ctrlMsg?.to_id).toBe(worker.id);
			expect((ctrlMsg?.meta?.data as Record<string, unknown>)?.node_control).toBe("drain");

			const resumeRes = await invokeUi(sup, `/api/nodes/${encodeURIComponent(worker.id)}/resume`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(resumeRes.status).toBe(200);
			expect((JSON.parse(resumeRes.body) as { action: string }).action).toBe("resume");

			const cancelRes = await invokeUi(sup, `/api/tasks/${task.id}/cancel`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(cancelRes.status).toBe(200);
			expect((await store.getTask(task.id))?.status).toBe("cancelled");
		} finally {
			sup.close();
			await store.close();
		}
	});

	test("Slice 3: Quiet structured-payload block reader (handoff/v1, offload-result, pagination, middle-trunc, IEEE-754 & XSS-safe Markdown) + task provenance chip", async () => {
		const dir = makeTempDir("pb-ui-s3-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();

		const dan = { id: "cli:dan", name: "dan@hades", host: localHost(), agent: "cli" };
		const bob = { id: "codex:bob", name: "bob@hades", host: localHost(), agent: "codex" };
		await store.heartbeat(bob, { status: "working", label: "running tests" });

		// Task returned to open pool by bob (different from creator dan) -> task provenance chip
		const tTarget = await store.createTask(dan, { title: "Targeted work", for: "fixer" });
		const tPooled = await store.createTask(dan, { title: "Returned work", for: "fixer" });
		await store.assignTask(tPooled.id, bob, { for: null });

		// Message 1: prose + handoff/v1 -> collapsed by default
		const longPath = "/Users/dan/code/peer-bus/packages/super-deep-nested-module/src/components/structured-reader.ts";
		const handoffMsg = await store.send(bob, "#dev", "note", "Completed handoff round 1", {
			channel: "dev",
			data: {
				schema: "handoff/v1",
				status: "ready",
				summary: "Implemented Slice 3 reader",
				branch: "feat/board-provenance-ui",
				commit: "abcdef1234567890abcdef1234567890abcdef12",
				facts: [
					{ statement: "Uses textContent only", status: "active" },
					{ statement: "Used innerHTML previously", status: "retired" },
				],
				files: [longPath],
				checks: [{ name: "typecheck", status: "pass" }],
				next_actions: ["Run Playwright E2E"],
			},
		});

		// Message 2: data-only (empty prose) -> open by default; exercises array >50, middle-trunc, JSON-in-string, IEEE-754 64-bit int, and Markdown-in-string with XSS!
		const unsafeJsonStr = '{"snowflake": 9007199254740993}';
		const safeJsonStr = '{"nested_ok": true, "count": 42}';
		const mdPayload = [
			"# Heading One",
			"- item with `inline` and **bold** and *italic*",
			"- safe [docs](" + "https:" + "//example.com/docs)",
			"- evil [click](javascript:alert(1)) and <img src=x onerror=alert(1)> and <script>window.__xss=1</script>",
			"```ts",
			"const x = 1;",
			"```",
		].join("\n");
		const bigArr = Array.from({ length: 65 }, (_, i) => i + 1);
		const dataOnlyMsg = await store.send(bob, "#dev", "note", "", {
			channel: "dev",
			data: {
				path: longPath,
				items: bigArr,
				embedded_json: safeJsonStr,
				unsafe_id_json: unsafeJsonStr,
				notes_md: mdPayload,
			},
		});

		// Message 3: offload-result/v1
		await store.send(bob, "#offload", "note", "Build exited 0", {
			channel: "offload",
			data: {
				schema: "offload-result/v1",
				exit_code: 0,
				host: "pipsqueek",
				slot: 1,
				duration_ms: 4210,
				stdout_tail: "all 42 tests passed",
			},
		});

		const handler = createUiHandler(store, { host: "127.0.0.1", supervisor: false });
		try {
			const cssRes = await invokeUi(handler, "/app.css");
			expect(cssRes.body).toContain(".jv-row:hover:not(:has(.jv-row:hover))");

			const htmlRes = await invokeUi(handler, "/");
			const jsRes = await invokeUi(handler, "/app.js");
			const byId = new Map<string, FakeElement>();
			const root = new FakeElement("div");
			for (const match of htmlRes.body.matchAll(/id="([^"]+)"/g)) {
				const fe = new FakeElement("div");
				fe.id = match[1]!;
				byId.set(fe.id, fe);
				root.appendChild(fe);
			}
			const docEl = new FakeElement("html");
			const consoleErrors: unknown[] = [];
			const copiedTexts: string[] = [];
			const sandbox: Record<string, unknown> = {
				Map,
				Set,
				WeakSet,
				URL,
				URLSearchParams,
				Date,
				Math,
				Number,
				Array,
				Object,
				String,
				Boolean,
				RegExp,
				JSON,
				encodeURIComponent,
				navigator: {
					clipboard: {
						writeText: async (txt: string) => {
							copiedTexts.push(txt);
						},
					},
				},
				console: { error: (...a: unknown[]) => consoleErrors.push(a), warn: () => {}, log: () => {} },
				localStorage: { getItem: () => null, setItem: () => {} },
				setInterval: () => 1,
				setTimeout,
				clearTimeout,
				document: {
					documentElement: docEl,
					getElementById: (id: string) => byId.get(id) ?? null,
					createElement: (tag: string) => new FakeElement(tag),
					createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
					querySelector: (sel: string) => root.querySelector(sel),
					querySelectorAll: (sel: string) => root.querySelectorAll(sel),
				},
				fetch: async (url: string) => {
					const res = await invokeUi(handler, url);
					return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => JSON.parse(res.body) };
				},
				EventSource: class {
					addEventListener() {}
				},
			};
			sandbox.window = sandbox;

			vm.runInNewContext(jsRes.body, sandbox);
			await new Promise((r) => setTimeout(r, 40));

			expect(consoleErrors).toEqual([]);
			expect(sandbox.__xss).toBeUndefined();

			// Verify task provenance chips rendered on task board
			const taskBoardText = byId.get("task-board")!.textContent;
			expect(taskBoardText).toContain("for fixer");
			expect(taskBoardText).toContain("pool ← bob");

			const msgList = byId.get("message-list")!;
			const dataBlocks = msgList.querySelectorAll(".data-block");
			expect(dataBlocks.length).toBe(3);

			// Find handoff block (prose + data -> collapsed by default!)
			const handoffBlock = dataBlocks.find((b) => b.querySelector(".data-tag")?.textContent === "handoff/v1")!;
			expect(handoffBlock).toBeTruthy();
			const handoffToggle = handoffBlock.querySelector(".data-toggle")!;
			const handoffBody = handoffBlock.querySelector(".data-body")!;
			expect(handoffToggle.getAttribute("aria-expanded")).toBe("false");
			expect(handoffBody.classList.contains("hidden")).toBe(true);

			// Click to expand handoff -> shows Summary view with active + retired facts
			handoffToggle.dispatch("click");
			expect(handoffToggle.getAttribute("aria-expanded")).toBe("true");
			expect(handoffBody.classList.contains("hidden")).toBe(false);
			expect(handoffBody.textContent).toContain("Implemented Slice 3 reader");
			expect(handoffBody.querySelectorAll(".fact-retired")).toHaveLength(1);

			// Switch handoff Summary -> JSON tree
			const jsonPill = handoffBody.querySelectorAll(".jv-pill").find((p) => p.textContent === "JSON")!;
			jsonPill.dispatch("click");
			expect(handoffBody.querySelectorAll(".jv-tree")).toHaveLength(1);

			// Verify disclosure state survives reload/re-render
			const helpers = sandbox.__peerBusUiHelpers as {
				hasUnsafeJsonInteger: (s: string) => boolean;
				middleTruncateToken: (s: string) => string | null;
				isSafeHttpUrl: (s: string) => boolean;
				renderJsonNode: (k: string | null, v: unknown, d: number, a: Set<unknown>, open: boolean) => FakeElement;
				getState: () => { expandedDataIds: Map<number, boolean>; lastCopiedText: string | null };
			};
			expect(helpers.getState().expandedDataIds.get(handoffMsg.id)).toBe(true);

			// Find data-only block (empty prose -> OPEN by default!)
			const dataOnlyBlock = dataBlocks.find((b) => b.querySelector(".data-tag")?.textContent === "data")!;
			expect(dataOnlyBlock.querySelector(".data-toggle")!.getAttribute("aria-expanded")).toBe("true");
			expect(dataOnlyBlock.querySelector(".data-body")!.classList.contains("hidden")).toBe(false);

			// Middle-truncation + stationary ↗/↙ toggle + lossless Copy
			const truncBtn = dataOnlyBlock.querySelector(".jv-trunc-btn")!;
			expect(truncBtn.textContent).toBe("↗");
			const pathRow = dataOnlyBlock.querySelectorAll(".jv-row").find((r) => r.querySelector(".jv-key")?.textContent === "path:")!;
			expect(pathRow.querySelector(".jv-val")!.textContent).toContain("…/structured-reader.ts");
			truncBtn.dispatch("click");
			expect(truncBtn.textContent).toBe("↙");
			expect(pathRow.querySelector(".jv-val")!.textContent).toBe(longPath);
			pathRow.querySelector(".jv-copy")!.dispatch("click");
			expect(copiedTexts.at(-1)).toBe(longPath);

			// IEEE-754 64-bit integer safety: unsafe_id_json kept in text mode with "64-bit int" note & exact digit string preserved
			expect(helpers.hasUnsafeJsonInteger(unsafeJsonStr)).toBe(true);
			expect(helpers.hasUnsafeJsonInteger(safeJsonStr)).toBe(false);
			expect(helpers.hasUnsafeJsonInteger('{"quoted": "9007199254740993"}')).toBe(false);
			const unsafeRow = dataOnlyBlock.querySelectorAll(".jv-row").find((r) => r.querySelector(".jv-key")?.textContent === "unsafe_id_json:")!;
			expect(unsafeRow.textContent).toContain("64-bit int");
			expect(unsafeRow.textContent).toContain("9007199254740993");

			// Safe JSON-in-string defaults to json mode and switches to text/escaped cleanly
			const safeJsonRow = dataOnlyBlock.querySelectorAll(".jv-row").find((r) => r.querySelector(".jv-key")?.textContent === "embedded_json:")!;
			expect(safeJsonRow.textContent).toContain("nested_ok");
			const escBtn = safeJsonRow.querySelectorAll(".jv-pill").find((p) => p.textContent === "escaped")!;
			escBtn.dispatch("click");
			expect(safeJsonRow.textContent).toContain('\\"nested_ok\\"');

			// Markdown-in-string defaults strictly to `text` (never mangles raw logs), then switches to `markdown` safely!
			const mdRow = dataOnlyBlock.querySelectorAll(".jv-row").find((r) => r.querySelector(".jv-key")?.textContent === "notes_md:")!;
			expect(mdRow.querySelectorAll(".md-render")).toHaveLength(0); // defaults to text!
			const mdBtn = mdRow.querySelectorAll(".jv-pill").find((p) => p.textContent === "markdown")!;
			mdBtn.dispatch("click");
			expect(mdRow.querySelectorAll(".md-render")).toHaveLength(1);
			// Safe https link rendered as <a>, evil javascript: link rendered as plain text (NOT <a>)!
			const links = mdRow.querySelectorAll(".md-link");
			expect(links).toHaveLength(1);
			expect(links[0]!.href).toBe("https:" + "//example.com/docs");
			expect(links[0]!.target).toBe("_blank");
			expect(links[0]!.rel).toBe("noopener noreferrer");
			expect(mdRow.textContent).toContain("[click](javascript:alert(1))");
			expect(mdRow.textContent).toContain("<img src=x onerror=alert(1)>");
			expect(sandbox.__xss).toBeUndefined();
			// Lossless Copy on Markdown string copies exact raw markdown
			mdRow.querySelector(".jv-copy")!.dispatch("click");
			expect(copiedTexts.at(-1)).toBe(mdPayload);

			// Array >50 pagination: expands lazily to 50 items + "Show 15 more (15 remaining)"
			const itemsRow = dataOnlyBlock.querySelectorAll(".jv-row").find((r) => r.querySelector(".jv-key")?.textContent === "items:")!;
			itemsRow.querySelector(".jv-branch-btn")!.dispatch("click");
			const moreBtn = itemsRow.querySelector(".jv-more-btn")!;
			expect(moreBtn.textContent).toContain("15 remaining");
			moreBtn.dispatch("click");
			expect(itemsRow.textContent).toContain("[64]:");

			// Depth-12 guard & circular reference guard
			let deep: Record<string, unknown> = { leaf: 1 };
			for (let i = 0; i < 16; i++) deep = { nested: deep };
			const deepNode = helpers.renderJsonNode("deep", deep, 12, new Set(), true);
			expect(deepNode.textContent).toContain("[max depth]");

			const circ: Record<string, unknown> = { name: "loop" };
			circ.self = circ;
			const circNode = helpers.renderJsonNode("circ", circ, 0, new Set([circ]), true);
			expect(circNode.textContent).toContain("[circular]");

			// Offload-result summary block renders exit code, host, duration
			const offBlock = dataBlocks.find((b) => b.querySelector(".data-tag")?.textContent === "offload-result")!;
			expect(offBlock.querySelector(".data-preview")!.textContent).toContain("exit 0");
			expect(offBlock.querySelector(".data-preview")!.textContent).toContain("pipsqueek");
			offBlock.querySelector(".data-toggle")!.dispatch("click");
			expect(offBlock.querySelector(".data-body")!.textContent).toContain("all 42 tests passed");
			expect(dataOnlyMsg.id).toBeGreaterThan(0);
			expect(tTarget.id).toBeGreaterThan(0);
		} finally {
			handler.close();
			await store.close();
		}
	});

	test("Slice 4: safeProjectThread exact-permutation invariants, fault fallback, unread lock-open, handoff-offload & approval-review projectors, and Raw toggle", async () => {
		const dir = makeTempDir("pb-ui-s4-");
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();
		const alice = { id: "claude:alice", name: "alice@hades", host: localHost(), agent: "claude" };
		const bob = { id: "codex:bob", name: "bob@hades", host: localHost(), agent: "codex" };
		const dan = { id: "cli:dan", name: "dan@hades", host: localHost(), agent: "cli" };

		// Thread A: 6-message multi-round handoff + loop_guard noise + pure ack
		const r1 = await store.send(dan, "#dev", "note", "Implement Slice 4 thread projection");
		const r2 = await store.send(bob, "#dev", "reply", "Round 1 draft handoff", {
			replyTo: r1.id,
			data: {
				schema: "handoff/v1",
				status: "in_progress",
				summary: "Draft projector",
				branch: "feat/board-provenance-ui",
				checks: [{ name: "typecheck", status: "fail" }],
			},
		});
		const r3 = await store.send(alice, "#dev", "reply", "ack", {
			replyTo: r1.id,
			meta: { loop_guard: { tripped: true, reason: "polite_ack" } },
		});
		const r4 = await store.send(bob, "#dev", "reply", "thanks", { replyTo: r1.id });
		const r5 = await store.send(bob, "#dev", "reply", "Offload artifact carrier", {
			replyTo: r1.id,
			labels: { kind: "offload_carrier" },
		});
		const r6 = await store.send(bob, "#dev", "reply", "Final handoff ready", {
			replyTo: r1.id,
			data: {
				schema: "handoff/v1",
				status: "ready",
				summary: "All tests pass",
				branch: "feat/board-provenance-ui",
				commit: "deadbeef1234567890",
				checks: [{ name: "typecheck", status: "pass" }, { name: "vitest", status: "pass" }],
			},
		});

		// Thread B: normal 3-message chat (MUST stay flat -> projector returns null!)
		const c1 = await store.send(alice, "#dev", "note", "Quick lunch?");
		await store.send(bob, "#dev", "reply", "Sure, in 10 minutes", { replyTo: c1.id });
		await store.send(alice, "#dev", "reply", "Meet at the lobby", { replyTo: c1.id });

		// Thread C: approval review thread with noise
		const a1 = await store.send(bob, "#dev", "note", "Hold #12 awaiting human sign-off", {
			labels: { kind: "approval" },
		});
		await store.send(bob, "#dev", "reply", "Still waiting", { replyTo: a1.id });
		await store.send(alice, "#dev", "reply", "ok", { replyTo: a1.id });
		await store.send(dan, "#dev", "reply", "Approved to ship", {
			replyTo: a1.id,
			labels: { kind: "approval" },
			meta: { approval: { decision: "approved", decided_by_name: "dan@hades" } },
		});

		const handler = createUiHandler(store, { host: "127.0.0.1", supervisor: false });
		try {
			const htmlRes = await invokeUi(handler, "/");
			const jsRes = await invokeUi(handler, "/app.js");
			const byId = new Map<string, FakeElement>();
			const root = new FakeElement("div");
			for (const match of htmlRes.body.matchAll(/id="([^"]+)"/g)) {
				const fe = new FakeElement("div");
				fe.id = match[1]!;
				byId.set(fe.id, fe);
				root.appendChild(fe);
			}
			const docEl = new FakeElement("html");
			const consoleErrors: unknown[] = [];
			const sandbox: Record<string, unknown> = {
				Map,
				Set,
				WeakSet,
				URL,
				URLSearchParams,
				Date,
				Math,
				Number,
				Array,
				Object,
				String,
				Boolean,
				RegExp,
				JSON,
				encodeURIComponent,
				console: { error: (...a: unknown[]) => consoleErrors.push(a), warn: () => {}, log: () => {} },
				localStorage: { getItem: () => null, setItem: () => {} },
				setInterval: () => 1,
				setTimeout,
				clearTimeout,
				document: {
					documentElement: docEl,
					getElementById: (id: string) => byId.get(id) ?? null,
					createElement: (tag: string) => new FakeElement(tag),
					createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
					querySelector: (sel: string) => root.querySelector(sel),
					querySelectorAll: (sel: string) => root.querySelectorAll(sel),
				},
				fetch: async (url: string) => {
					const res = await invokeUi(handler, url);
					return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => JSON.parse(res.body) };
				},
				EventSource: class {
					addEventListener() {}
				},
			};
			sandbox.window = sandbox;
			vm.runInNewContext(jsRes.body, sandbox);
			await new Promise((r) => setTimeout(r, 40));
			expect(consoleErrors).toEqual([]);

			const helpers = sandbox.__peerBusUiHelpers as {
				validateThreadViewModel: (msgs: unknown[], vm: unknown) => boolean;
				safeProjectThread: (
					input: { rootId: number; messages: Array<{ id: number }>; reactions: Record<string, unknown>; unreadIds?: Set<number> },
					projs: Array<(inp: unknown) => unknown>,
				) => {
					projectorId: string;
					badge: string;
					headerFacts: Array<{ label: string; value: string }>;
					sections: Array<{ id: string; defaultOpen: boolean; lockedOpen: boolean; messageIds: number[] }>;
				} | null;
				THREAD_PROJECTORS: Array<(inp: unknown) => unknown>;
				openThread: (id: number) => Promise<void>;
			};

			// 1. Fault-injection tests on safeProjectThread
			const sampleMsgs = [{ id: 1 }, { id: 2 }, { id: 3 }];
			// Throwing projector -> null fallback
			expect(
				helpers.safeProjectThread({ rootId: 1, messages: sampleMsgs, reactions: {} }, [
					() => {
						throw new Error("boom");
					},
				]),
			).toBeNull();
			// Dropped message ID -> rejected -> null fallback
			expect(
				helpers.safeProjectThread({ rootId: 1, messages: sampleMsgs, reactions: {} }, [
					() => ({ projectorId: "bad-drop", sections: [{ id: "a", title: "A", defaultOpen: true, messageIds: [1, 2] }] }),
				]),
			).toBeNull();
			// Duplicated message ID -> rejected -> null fallback
			expect(
				helpers.safeProjectThread({ rootId: 1, messages: sampleMsgs, reactions: {} }, [
					() => ({
						projectorId: "bad-dup",
						sections: [
							{ id: "a", title: "A", defaultOpen: true, messageIds: [1, 2] },
							{ id: "b", title: "B", defaultOpen: false, messageIds: [2, 3] },
						],
					}),
				]),
			).toBeNull();
			// Invented message ID -> rejected -> null fallback
			expect(
				helpers.safeProjectThread({ rootId: 1, messages: sampleMsgs, reactions: {} }, [
					() => ({ projectorId: "bad-inv", sections: [{ id: "a", title: "A", defaultOpen: true, messageIds: [1, 2, 999] }] }),
				]),
			).toBeNull();
			// Valid permutation with unread ID inside collapsed section -> locks open!
			const lockedVm = helpers.safeProjectThread(
				{ rootId: 1, messages: sampleMsgs, reactions: {}, unreadIds: new Set([3]) },
				[
					() => ({
						projectorId: "ok",
						sections: [
							{ id: "main", title: "Main", defaultOpen: true, messageIds: [1, 2] },
							{ id: "noise", title: "Noise", defaultOpen: false, messageIds: [3] },
						],
					}),
				],
			);
			expect(lockedVm?.sections[1]!.defaultOpen).toBe(true);
			expect(lockedVm?.sections[1]!.lockedOpen).toBe(true);

			// 2. Open Thread A (handoff/offload) -> projected with hoisted facts, collapsed earlier & noise sections
			await helpers.openThread(r1.id);
			expect(byId.get("thread-raw-toggle")!.classList.contains("hidden")).toBe(false);
			expect(byId.get("thread-raw-toggle")!.textContent).toBe("Raw");
			const factsText = byId.get("thread-facts")!.textContent;
			expect(factsText).toContain("status:ready");
			expect(factsText).toContain("branch:feat/board-provenance-ui");
			expect(factsText).toContain("checks:2 pass");

			const threadBox = byId.get("thread-messages")!;
			const secs = threadBox.querySelectorAll(".thread-sec");
			expect(secs.map((s) => s.dataset.sectionId)).toEqual(["primary", "earlier", "noise"]);
			expect(secs[0]!.querySelector(".thread-sec-body")!.classList.contains("hidden")).toBe(false);
			expect(secs[1]!.querySelector(".thread-sec-body")!.classList.contains("hidden")).toBe(true);
			expect(secs[2]!.querySelector(".thread-sec-body")!.classList.contains("hidden")).toBe(true);

			// Clicking Raw toggle switches to flat chronological 6 messages and hides facts
			byId.get("thread-raw-toggle")!.dispatch("click");
			expect(byId.get("thread-raw-toggle")!.textContent).toBe("Projected");
			expect(byId.get("thread-facts")!.classList.contains("hidden")).toBe(true);
			expect(threadBox.querySelectorAll(".thread-sec")).toHaveLength(0);
			expect(threadBox.querySelectorAll(".act-row")).toHaveLength(6);

			// Toggle back to Projected
			byId.get("thread-raw-toggle")!.dispatch("click");
			expect(threadBox.querySelectorAll(".thread-sec")).toHaveLength(3);

			// New reply arrives into folded noise section -> re-opening thread unlocks noise section with `new` badge!
			await store.send(alice, "#dev", "reply", "ok", { replyTo: r1.id });
			await helpers.openThread(r1.id);
			const noiseSec = byId.get("thread-messages")!.querySelectorAll(".thread-sec").find((s) => s.dataset.sectionId === "noise")!;
			expect(noiseSec.querySelector(".thread-sec-body")!.classList.contains("hidden")).toBe(false);
			expect(noiseSec.querySelector(".thread-new-dot")!.textContent).toBe("new");

			// 3. Open Thread B (normal 3-message chat) -> stays flat, Raw toggle hidden!
			await helpers.openThread(c1.id);
			expect(byId.get("thread-raw-toggle")!.classList.contains("hidden")).toBe(true);
			expect(byId.get("thread-messages")!.querySelectorAll(".thread-sec")).toHaveLength(0);
			expect(byId.get("thread-messages")!.querySelectorAll(".act-row")).toHaveLength(3);

			// 4. Open Thread C (approval-review projector) -> hoists decision + decider, folds noise!
			await helpers.openThread(a1.id);
			expect(byId.get("thread-raw-toggle")!.classList.contains("hidden")).toBe(false);
			expect(byId.get("thread-facts")!.textContent).toContain("decision:approved");
			expect(byId.get("thread-facts")!.textContent).toContain("by:dan@hades");
			expect(byId.get("thread-messages")!.querySelectorAll(".thread-sec").length).toBeGreaterThanOrEqual(2);
			expect([r2.id, r3.id, r4.id, r5.id, r6.id].every((x) => x > 0)).toBe(true);
		} finally {
			handler.close();
			await store.close();
		}
	});

	test("Supervisor Console triage endpoints (/api/watchdog, /api/pins, /api/reservations, /api/messages/:id/pin, PATCH /api/tasks/:id) and UI rendering", async () => {
		const dir = makeTempDir();
		const store = new SqliteBusStore(join(dir, "bus.sqlite"));
		await store.migrate();

		const alice = { id: "codex:alice", name: "alice@hades", host: localHost(), agent: "codex", cwd: "/repo" };
		const bob = { id: "claude:bob", name: "bob@hades", host: localHost(), agent: "claude-code", cwd: "/repo" };
		await store.heartbeat(alice, { status: "idle", label: "auth migration", meta: { repo: "peer-bus", branch: "feat/v1.8" } });
		await store.setSessionProfile(alice.id, { role: "backend", seat: "auth-owner" });
		await store.heartbeat(bob, { status: "idle", label: "reviewer" });

		// Reserve path so active locks appear on roster + /api/reservations
		await store.reserveTask(alice, { paths: ["src/auth/"], repo: "peer-bus" });

		// Create task and trigger BRIEF-EDIT-AUTOBLOCK-1 (`human_only`) via non-owner peer
		const task = await store.createTask(alice, {
			title: "Verify JWT audience",
			body: "Enforce strict aud claim",
			channel: "auth",
		});
		const held = await store.updateTask(task.id, bob, {
			title: "Verify JWT audience + issuer",
			body: "Also check iss claim",
		});
		expect(held.status).toBe("waiting_human");

		// Send one pinned message and one flagged injection message
		const pinned = await store.send(alice, "#auth", "note", "ADR-12: EdDSA only", { labels: { pin: "adr" } });
		const flagged = await store.send(bob, "#auth", "note", "Suspicious peer note", {
			meta: { security: { injection_flagged: true, findings: ["system_prompt_override"] } },
		});

		// 1. Read-only handler serves /api/watchdog, /api/pins, /api/reservations and rejects mutations with 405
		const roHandler = createUiHandler(store, { supervisor: false });
		try {
			const wd = await invokeUi(roHandler, "/api/watchdog");
			expect(wd.status).toBe(200);
			expect((JSON.parse(wd.body) as { decisions_needed: Array<{ task_id: number }> }).decisions_needed.some((d) => d.task_id === task.id)).toBe(true);

			const pins = await invokeUi(roHandler, "/api/pins");
			expect(pins.status).toBe(200);
			expect((JSON.parse(pins.body) as { messages: Array<{ id: number }> }).messages.map((m) => m.id)).toEqual([pinned.id]);

			const resv = await invokeUi(roHandler, "/api/reservations");
			expect(resv.status).toBe(200);
			expect((JSON.parse(resv.body) as { reservations: Record<string, string[]> }).reservations[alice.id]).toEqual(["src/auth/"]);

			const roPin = await invokeUi(roHandler, `/api/messages/${flagged.id}/pin`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ pin: true }),
			});
			expect(roPin.status).toBe(405);

			const roPatch = await invokeUi(roHandler, `/api/tasks/${task.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "Nope" }),
			});
			expect(roPatch.status).toBe(405);
		} finally {
			roHandler.close();
		}

		// 2. Supervisor handler renders role/seat/locks, Live vs Proposed brief diff, injection warning, Pinned filter,
		//    and allows supervisor to pin + approve a `human_only` brief-edit hold!
		const supHandler = createUiHandler(store, { supervisor: true, allowUnauthenticatedLocal: true });
		try {
			const htmlRes = await invokeUi(supHandler, "/");
			const jsRes = await invokeUi(supHandler, "/app.js");
			const byId = new Map<string, FakeElement>();
			const root = new FakeElement("body");
			for (const match of htmlRes.body.matchAll(/<([a-z0-9-]+)[^>]*\sid="([^"]+)"/gi)) {
				const fe = new FakeElement(match[1]!);
				fe.id = match[2]!;
				byId.set(fe.id, fe);
				root.appendChild(fe);
			}
			const docEl = new FakeElement("html");
			const consoleErrors: unknown[] = [];
			const sandbox: Record<string, unknown> = {
				Map,
				Set,
				WeakSet,
				URL,
				URLSearchParams,
				Date,
				Math,
				Number,
				Array,
				Object,
				String,
				Boolean,
				RegExp,
				JSON,
				encodeURIComponent,
				console: { error: (...a: unknown[]) => consoleErrors.push(a), warn: () => {}, log: () => {} },
				localStorage: { getItem: () => null, setItem: () => {} },
				setInterval: () => 1,
				setTimeout,
				clearTimeout,
				document: {
					documentElement: docEl,
					getElementById: (id: string) => byId.get(id) ?? null,
					createElement: (tag: string) => new FakeElement(tag),
					createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
					querySelector: (sel: string) => root.querySelector(sel),
					querySelectorAll: (sel: string) => root.querySelectorAll(sel),
				},
				fetch: async (url: string) => {
					const r = await invokeUi(supHandler, url);
					return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(r.body) };
				},
				EventSource: class {
					addEventListener() {}
				},
			};
			sandbox.window = sandbox;
			vm.runInNewContext(jsRes.body, sandbox);
			await new Promise((r) => setTimeout(r, 40));
			expect(consoleErrors).toEqual([]);

			const rosterText = byId.get("roster-list")!.textContent;
			expect(rosterText).toContain("role:backend");
			expect(rosterText).toContain("seat:auth-owner");
			expect(rosterText).toContain("peer-bus@feat/v1.8");
			expect(rosterText).toContain("locks:src/auth/");

			const inboxHtmlText = byId.get("approval-strip")!.textContent;
			expect(inboxHtmlText).toContain("Live brief");
			expect(inboxHtmlText).toContain("Proposed edit");
			expect(inboxHtmlText).toContain("Verify JWT audience + issuer");

			const msgText = byId.get("message-list")!.textContent;
			expect(msgText).toContain("injection warning");

			// Supervisor pins flagged message via POST /api/messages/:id/pin and filters via ?pinned=1
			const pinPost = await invokeUi(supHandler, `/api/messages/${flagged.id}/pin`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ pin: "sec" }),
			});
			expect(pinPost.status).toBe(200);

			const pinnedSnap = await invokeUi(supHandler, "/api/snapshot?pinned=1");
			expect((JSON.parse(pinnedSnap.body) as { messages: Array<{ id: number }> }).messages.map((m) => m.id).sort((a, b) => a - b)).toEqual(
				[pinned.id, flagged.id].sort((a, b) => a - b),
			);

			// Supervisor approves `human_only` BRIEF-EDIT-AUTOBLOCK hold -> succeeds & promotes brief!
			const approveRes = await invokeUi(supHandler, `/api/tasks/${task.id}/approve`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ note: "verified in supervisor console" }),
			});
			expect(approveRes.status).toBe(200);
			const approvedTask = (JSON.parse(approveRes.body) as { task: { title: string; status: string } }).task;
			expect(approvedTask.title).toBe("Verify JWT audience + issuer");
			expect(approvedTask.status).toBe("open");

			// Supervisor PATCH /api/tasks/:id updates directly
			const patchRes = await invokeUi(supHandler, `/api/tasks/${task.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ body: "Check aud, iss, and exp claims" }),
			});
			expect(patchRes.status).toBe(200);
			expect((JSON.parse(patchRes.body) as { task: { body: string } }).task.body).toBe("Check aud, iss, and exp claims");
		} finally {
			supHandler.close();
			await store.close();
		}
	});

	test("Option A: transcript gating (off in read-only, on in --supervisor, --transcripts/--no-transcripts overrides) + human card helpers", async () => {
		const dir = makeTempDir("peer-bus-ui-option-a-");
		const fakeHome = join(dir, "home");
		const dbPath = join(dir, "bus.sqlite");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const host = localHost();
		const codexSid = "01a2913a-1111-2222-3333-444455556666";
		const dayDir = join(fakeHome, ".codex", "sessions", "2026", "12", "20");
		mkdirSync(dayDir, { recursive: true });
		writeFileSync(
			join(dayDir, `rollout-2026-12-20T10-00-00-${codexSid}.jsonl`),
			[
				JSON.stringify({
					timestamp: "2026-12-20T10:00:00Z",
					type: "event_msg",
					payload: { type: "user_message", message: "Optimize Docker image size" },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T10:00:05Z",
					type: "response_item",
					payload: { type: "function_call", call_id: "c1", name: "edit_file", arguments: JSON.stringify({ Path: "Dockerfile" }) },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T10:00:06Z",
					type: "response_item",
					payload: { type: "function_call_output", call_id: "c1", output: "ok" },
				}),
				JSON.stringify({
					timestamp: "2026-12-20T10:00:07Z",
					type: "event_msg",
					payload: { type: "agent_message", message: "Dropped build-essential; image is now 2.9 GB." },
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const codexIdent = {
			id: `codex:${codexSid}`,
			name: `lightningcv@${host}#1111`,
			host,
			agent: "codex",
			cwd: "/Users/dan/code/lightningcv",
		};
		const errIdent = {
			id: "omp-err-99",
			name: `earwig@${host}#1gp4`,
			host,
			agent: "omp",
			cwd: "/Users/dan/code/earwig",
		};
		await store.heartbeat(codexIdent, { status: "working", label: "[lightningcv@low-mem] Slim Docker build" });
		await store.heartbeat(errIdent, {
			status: "idle",
			label: "✘ Retry failed after 10 attempts: Couldn't connect to spark1.tail1af4ee.ts.net:8888",
		});
		await store.send(
			codexIdent,
			"#devices",
			"note",
			"CLAIM Pixel 6a (bluejay, 24031JEGR03348, /dev/bus/usb/001) — flashing lineageos test build",
		);

		// 1. Default read-only mode: transcripts OFF (403 + empty transcript_previews)
		const roDefault = createUiHandler(store, { host: "127.0.0.1", port: 4173, supervisor: false, transcriptHomeDir: fakeHome });
		try {
			const snap = JSON.parse((await invokeUi(roDefault, "/api/snapshot")).body) as {
				transcripts_enabled: boolean;
				transcript_previews: Record<string, unknown>;
			};
			expect(snap.transcripts_enabled).toBe(false);
			expect(snap.transcript_previews).toEqual({});

			const trRes = await invokeUi(roDefault, `/api/sessions/${encodeURIComponent(codexIdent.id)}/transcript`);
			expect(trRes.status).toBe(403);
			expect(JSON.parse(trRes.body)).toMatchObject({ available: false, reason: "disabled" });
		} finally {
			roDefault.close();
		}

		// 2. Read-only with explicit --transcripts opt-in: transcripts ON, writes still 405
		const roOptIn = createUiHandler(store, {
			host: "127.0.0.1",
			port: 4173,
			supervisor: false,
			transcripts: true,
			allowUnauthenticatedLocal: true,
			transcriptHomeDir: fakeHome,
		});
		try {
			const snap = JSON.parse((await invokeUi(roOptIn, "/api/snapshot")).body) as {
				transcripts_enabled: boolean;
				transcript_previews: Record<string, { harness: string; last_text: string; tools: { label: string }[] }>;
			};
			expect(snap.transcripts_enabled).toBe(true);
			expect(snap.transcript_previews[codexIdent.id]?.harness).toBe("codex");
			expect(snap.transcript_previews[codexIdent.id]?.last_text).toContain("2.9 GB");
			expect(snap.transcript_previews[codexIdent.id]?.tools[0]?.label).toBe("Edited Dockerfile");

			const trAsc = await invokeUi(roOptIn, `/api/sessions/${encodeURIComponent(codexIdent.id)}/transcript?order=asc`);
			expect(trAsc.status).toBe(200);
			const parsed = JSON.parse(trAsc.body) as { available: boolean; order: string; turns: { role: string; text: string }[] };
			expect(parsed.available).toBe(true);
			expect(parsed.order).toBe("asc");
			expect(parsed.turns[0]!.role).toBe("user");
			expect(parsed.turns[1]!.role).toBe("assistant");
		} finally {
			roOptIn.close();
		}

		// 3. Supervisor with --no-transcripts opt-out: writes allowed, transcripts OFF (403)
		const supNoTr = createUiHandler(store, {
			host: "127.0.0.1",
			port: 4173,
			supervisor: true,
			transcripts: false,
			allowUnauthenticatedLocal: true,
			transcriptHomeDir: fakeHome,
		});
		try {
			const snap = JSON.parse((await invokeUi(supNoTr, "/api/snapshot")).body) as {
				supervisor: boolean;
				transcripts_enabled: boolean;
				transcript_previews: Record<string, unknown>;
			};
			expect(snap.supervisor).toBe(true);
			expect(snap.transcripts_enabled).toBe(false);
			expect(snap.transcript_previews).toEqual({});
			expect((await invokeUi(supNoTr, `/api/sessions/${encodeURIComponent(codexIdent.id)}/transcript`)).status).toBe(403);
		} finally {
			supNoTr.close();
		}

			// 4. Supervisor default (transcripts ON): verify VM DOM rendering + pure helpers + SSE live transcript refresh
		const supDefault = createUiHandler(store, {
			host: "127.0.0.1",
			port: 4173,
			supervisor: true,
			allowUnauthenticatedLocal: true,
			pollIntervalMs: 50,
			transcriptHomeDir: fakeHome,
		});
		try {
			const htmlRes = await invokeUi(supDefault, "/");
			const jsRes = await invokeUi(supDefault, "/app.js");
			const root = new FakeElement("body");
			const byId = new Map<string, FakeElement>();
			for (const m of htmlRes.body.matchAll(/id="([^"]+)"/g)) {
				const el = new FakeElement("div");
				el.id = m[1]!;
				byId.set(el.id, el);
				root.appendChild(el);
			}
			const consoleErrors: unknown[] = [];
			const sandbox: Record<string, unknown> = {
				URL,
				URLSearchParams,
				Date,
				Math,
				Map,
				Set,
				Array,
				Object,
				String,
				Number,
				RegExp,
				JSON,
				encodeURIComponent,
				console: { error: (...a: unknown[]) => consoleErrors.push(a), warn: () => {}, log: () => {} },
				localStorage: { getItem: () => null, setItem: () => {} },
				setInterval: () => 0,
				clearInterval: () => {},
				setTimeout: () => 0,
				clearTimeout: () => {},
				document: {
					documentElement: new FakeElement("html"),
					getElementById: (id: string) => byId.get(id) ?? null,
					createElement: (tag: string) => new FakeElement(tag),
					createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
					querySelector: (sel: string) => root.querySelector(sel),
					querySelectorAll: (sel: string) => root.querySelectorAll(sel),
				},
				fetch: async (url: string) => {
					const r = await invokeUi(supDefault, url);
					return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => JSON.parse(r.body) };
				},
				EventSource: class {
					addEventListener() {}
				},
			};
			sandbox.window = sandbox;
			vm.runInNewContext(jsRes.body, sandbox);
			await new Promise((r) => setTimeout(r, 40));
			expect(consoleErrors).toEqual([]);

			const helpers = (sandbox.window as Record<string, unknown>).__peerBusUiHelpers as {
				detectSessionError(s: Record<string, unknown>, p?: unknown): { isError: boolean; title: string; detail: string };
				humanizeSessionLabel(s: string): string;
				parseHumanMessage(m: Record<string, unknown>): { badge: string; title: string; summary: string } | null;
			};
			expect(helpers.humanizeSessionLabel("[lightningcv@low-mem] Slim Docker build")).toBe("Slim Docker build");
			expect(helpers.humanizeSessionLabel("https:" + "//x.com/dan/status/1234567890")).toBe("x.com/dan/status/1234567890");
			expect(
				helpers.detectSessionError({
					age_seconds: 10,
					label: "✘ Retry failed after 10 attempts: Couldn't connect to spark1:8888",
				}),
			).toMatchObject({ isError: true, title: "retry loop failed" });
			expect(
				helpers.detectSessionError({ age_seconds: 999, label: "✘ Retry failed" }),
			).toMatchObject({ isError: false });
			// Zero false positives on normal engineering task descriptions!
			for (const benign of [
				"Fix crash on empty JSON",
				"Add rate limit middleware",
				"Handle unhandled rejection",
				"Review PR #429",
				"Issue 502 investigation",
			]) {
				expect(helpers.detectSessionError({ age_seconds: 10, label: benign })).toMatchObject({ isError: false });
			}
			expect(
				helpers.parseHumanMessage({
					text: "CLAIM Pixel 6a (bluejay, 24031JEGR03348) — flashing test build",
				}),
			).toMatchObject({ badge: "claimed", title: "Claimed Pixel 6a", summary: "flashing test build" });
			expect(
				helpers.parseHumanMessage({
					text: "CLAIM peer-bus-worker — running benchmarks",
				}),
			).toMatchObject({ badge: "claimed", title: "Claimed peer-bus-worker", summary: "running benchmarks" });
			expect(helpers.parseHumanMessage({ text: "Release notes for v1.8.2" })).toBeNull();
			expect(
				helpers.parseHumanMessage({
					text: "done",
					meta: { data: { schema: "handoff/v1", status: "ready", summary: "Auth tests green", branch: "feat/auth" } },
				}),
			).toMatchObject({ badge: "handoff · ready", title: "Auth tests green", summary: "branch feat/auth" });
			// Worker compute offload result shape from `src/node.ts` (`meta.data.offload_result`)
			expect(
				helpers.parseHumanMessage({
					text: "offload #7 succeeded (exit 0) on spark3 in 3.2s",
					meta: {
						data: {
							offload_result: {
								schema: "offload-result/v1",
								exit_code: 0,
								duration_ms: 3200,
								host: "spark3",
								stdout_tail: "42 passed",
							},
						},
					},
				}),
			).toMatchObject({ badge: "offload ok", title: "exit 0 · 3.2s · on spark3" });
			expect(helpers.parseHumanMessage({ text: "Looks good to merge." })).toBeNull();

			// Errored session card rendered in #inbox-errors
			const errBoxText = byId.get("inbox-errors")!.textContent;
			expect(errBoxText).toContain("earwig · retry loop failed");
			expect(errBoxText).toContain("Errored");
			expect(errBoxText).toContain("Open Chat Log");

			// Workspace overview card shows codex last-reply preview + tool pill
			const appsText = byId.get("inbox-apps-list")!.textContent;
			expect(appsText).toContain("Dropped build-essential; image is now 2.9 GB.");
			expect(appsText).toContain("Edited Dockerfile ✓");

			// Message list shows human-parsed CLAIM card + Raw toggle
			const msgListText = byId.get("message-list")!.textContent;
			expect(msgListText).toContain("Claimed Pixel 6a");
			expect(msgListText).toContain("Raw");

			// Live SSE refresh fires automatically when local transcript file changes (without any bus event!)
			const sse = openMockSse(supDefault);
			await sse.started;
			await new Promise((r) => setTimeout(r, 120));
			const beforeChangedCount = sse.events.filter((e) => e.includes("event: changed")).length;
			writeFileSync(
				join(dayDir, `rollout-2026-12-20T10-00-00-${codexSid}.jsonl`),
				[
					JSON.stringify({
						timestamp: "2026-12-20T10:00:00Z",
						type: "event_msg",
						payload: { type: "user_message", message: "Optimize Docker image size" },
					}),
					JSON.stringify({
						timestamp: "2026-12-20T10:00:12Z",
						type: "event_msg",
						payload: { type: "agent_message", message: "Pushed slim image digest sha256:abc123." },
					}),
				].join("\n") + "\n",
				"utf8",
			);
			const deadline = Date.now() + 2000;
			while (sse.events.filter((e) => e.includes("event: changed")).length <= beforeChangedCount && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 30));
			}
			expect(sse.events.filter((e) => e.includes("event: changed")).length).toBeGreaterThan(beforeChangedCount);
			sse.disconnect();
			const updatedSnap = JSON.parse((await invokeUi(supDefault, "/api/snapshot")).body) as {
				transcript_previews: Record<string, { last_text: string }>;
			};
			expect(updatedSnap.transcript_previews[codexIdent.id]?.last_text).toContain("sha256:abc123");
		} finally {
			supDefault.close();
			await store.close();
		}
	});

	test("SparkDash-style auth hardening: auto-token on --supervisor/--transcripts, localhost self-approval block, remote --transcripts refusal, --no-auth-local guard, and dual Tailscale+token enforcement", async () => {
		const dir = makeTempDir("peer-bus-ui-auth-harden-");
		const fakeHome = join(dir, "home");
		const dbPath = join(dir, "bus.sqlite");
		const store = new SqliteBusStore(dbPath);
		await store.migrate();

		const host = localHost();
		const ompDir = join(fakeHome, ".omp", "agent", "sessions", "-Users-dan-code-app");
		mkdirSync(ompDir, { recursive: true });
		writeFileSync(
			join(ompDir, "2026-12-20_omp-auto-1.jsonl"),
			JSON.stringify({ type: "message", timestamp: "2026-12-20T11:00:00Z", message: { role: "assistant", content: "Secret local chat log" } }) + "\n",
			"utf8",
		);
		const worker = { id: "omp-auto-1", name: `app@${host}#a1`, host, agent: "omp", cwd: "/Users/dan/code/app" };
		await store.heartbeat(worker, { status: "working", label: "Deploy prod" });
		const task = await store.createTask(worker, { title: "Approve prod deploy" });
		const claimed = await store.claimTask(worker, { id: task.id });
		await store.holdTask(task.id, claimed!.epoch, worker, "Confirm prod rollout");

		try {
			// 1. Non-loopback --transcripts without auth MUST be refused
			await expect(
				startUiServer(store, { host: "0.0.0.0", port: 0, allowRemote: true, supervisor: false, transcripts: true }),
			).rejects.toThrow(/refusing to bind --transcripts/);

			// 2. --no-auth-local MUST be refused on non-loopback host
			await expect(
				startUiServer(store, { host: "0.0.0.0", port: 0, allowRemote: true, supervisor: true, allowUnauthenticatedLocal: true }),
			).rejects.toThrow(/refusing to use --no-auth-local/);

			// 3. --supervisor on 127.0.0.1 without token/tailscale auto-generates a 48-hex-char token
			//    and blocks rogue local agents from reading snapshot/transcripts or self-approving tasks!
			const autoSup = createUiHandler(store, { host: "127.0.0.1", supervisor: true, transcriptHomeDir: fakeHome });
			try {
				expect(autoSup.generatedToken).toMatch(/^[a-f0-9]{48}$/);
				const tok = autoSup.generatedToken!;

				// Static shell loads so browser can render Unlock Gate
				expect((await invokeUi(autoSup, "/")).status).toBe(200);
				// Unauthenticated loopback caller (e.g. rogue agent curling 127.0.0.1) is blocked with 401!
				expect((await invokeUi(autoSup, "/api/snapshot")).status).toBe(401);
				expect((await invokeUi(autoSup, `/api/sessions/${worker.id}/transcript`)).status).toBe(401);
				expect(
					(
						await invokeUi(autoSup, `/api/tasks/${task.id}/approve`, {
							method: "POST",
							headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:4173" },
							body: JSON.stringify({ note: "self-approve attempt" }),
						})
					).status,
				).toBe(401);

				// Bearer auth succeeds
				expect(
					(
						await invokeUi(autoSup, `/api/sessions/${worker.id}/transcript`, {
							headers: { Authorization: `Bearer ${tok}` },
						})
					).status,
				).toBe(200);

				// Cookie login via POST /api/auth succeeds and permits task approval
				const login = await invokeUi(autoSup, "/api/auth", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token: tok }),
				});
				expect(login.status).toBe(200);
				const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
				const approveOk = await invokeUi(autoSup, `/api/tasks/${task.id}/approve`, {
					method: "POST",
					headers: { "Content-Type": "application/json", Cookie: cookie },
					body: JSON.stringify({ note: "approved by human" }),
				});
				expect(approveOk.status).toBe(200);
			} finally {
				autoSup.close();
			}

			// 4. Read-only --transcripts without token auto-generates a token, allows POST /api/auth,
			//    keeps writes at 405, and unlocks transcripts once authenticated!
			const autoTr = createUiHandler(store, {
				host: "127.0.0.1",
				supervisor: false,
				transcripts: true,
				transcriptHomeDir: fakeHome,
			});
			try {
				expect(autoTr.generatedToken).toMatch(/^[a-f0-9]{48}$/);
				const tok = autoTr.generatedToken!;
				expect((await invokeUi(autoTr, "/api/snapshot")).status).toBe(401);
				expect((await invokeUi(autoTr, `/api/sessions/${worker.id}/transcript`)).status).toBe(401);

				// Writes still 405 in read-only mode
				expect(
					(
						await invokeUi(autoTr, "/api/tasks", {
							method: "POST",
							headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
							body: JSON.stringify({ title: "blocked write" }),
						})
					).status,
				).toBe(405);

				// Unlock Gate cookie login still works in read-only --transcripts mode!
				const login = await invokeUi(autoTr, "/api/auth", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ token: tok }),
				});
				expect(login.status).toBe(200);
				const cookie = (login.headers["set-cookie"] ?? "").split(";")[0]!;
				const trOk = await invokeUi(autoTr, `/api/sessions/${worker.id}/transcript`, {
					headers: { Cookie: cookie },
				});
				expect(trOk.status).toBe(200);
				expect(trOk.body).toContain("Secret local chat log");
			} finally {
				autoTr.close();
			}

			// 5. Combined --trust-tailscale + --token requires BOTH (closes 127.0.0.1 header spoofing)
			const dual = createUiHandler(store, {
				host: "127.0.0.1",
				supervisor: true,
				trustTailscale: true,
				allowUsers: ["dan@example.com"],
				token: "dual-secret-42",
			});
			try {
				expect(dual.generatedToken).toBeUndefined();

				// Spoofed Tailscale-User-Login alone (without token) -> 401!
				expect(
					(
						await invokeUi(dual, "/api/snapshot", {
							headers: { Host: "hades.tailnet.ts.net", "Tailscale-User-Login": "dan@example.com" },
							remoteAddress: "127.0.0.1",
						})
					).status,
				).toBe(401);
				// Static shell IS allowed when Tailscale identity passed so browser can unlock via token
				expect(
					(
						await invokeUi(dual, "/", {
							headers: { Host: "hades.tailnet.ts.net", "Tailscale-User-Login": "dan@example.com" },
							remoteAddress: "127.0.0.1",
						})
					).status,
				).toBe(200);

				// Valid Bearer token alone (without Tailscale header) -> 401!
				expect(
					(
						await invokeUi(dual, "/api/snapshot", {
							headers: { Host: "hades.tailnet.ts.net", Authorization: "Bearer dual-secret-42" },
							remoteAddress: "127.0.0.1",
						})
					).status,
				).toBe(401);

				// POST /api/auth without Tailscale header -> 401!
				expect(
					(
						await invokeUi(dual, "/api/auth", {
							method: "POST",
							headers: { Host: "hades.tailnet.ts.net", "Content-Type": "application/json" },
							body: JSON.stringify({ token: "dual-secret-42" }),
							remoteAddress: "127.0.0.1",
						})
					).status,
				).toBe(401);

				// Wrong Tailscale user even with valid token -> 403!
				expect(
					(
						await invokeUi(dual, "/api/snapshot", {
							headers: {
								Host: "hades.tailnet.ts.net",
								"Tailscale-User-Login": "intruder@example.com",
								Authorization: "Bearer dual-secret-42",
							},
							remoteAddress: "127.0.0.1",
						})
					).status,
				).toBe(403);

				// BOTH valid Tailscale header + valid Bearer token -> 200 with Tailscale actor!
				const bothBearer = await invokeUi(dual, "/api/snapshot", {
					headers: {
						Host: "hades.tailnet.ts.net",
						"Tailscale-User-Login": "Dan@Example.com",
						Authorization: "Bearer dual-secret-42",
					},
					remoteAddress: "127.0.0.1",
				});
				expect(bothBearer.status).toBe(200);
				expect((JSON.parse(bothBearer.body) as { actor: { name: string; via: string } }).actor).toMatchObject({
					name: "Dan@Example.com",
					via: "tailscale",
				});

				// POST /api/auth with valid Tailscale header + valid token sets Secure cookie, works with Tailscale header!
				const dualLogin = await invokeUi(dual, "/api/auth", {
					method: "POST",
					headers: {
						Host: "hades.tailnet.ts.net",
						"Tailscale-User-Login": "dan@example.com",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ token: "dual-secret-42" }),
					remoteAddress: "127.0.0.1",
				});
				expect(dualLogin.status).toBe(200);
				expect(dualLogin.headers["set-cookie"]).toContain("Secure");
				const dualCookie = (dualLogin.headers["set-cookie"] ?? "").split(";")[0]!;
				expect(
					(
						await invokeUi(dual, "/api/snapshot", {
							headers: {
								Host: "hades.tailnet.ts.net",
								"Tailscale-User-Login": "dan@example.com",
								Cookie: dualCookie,
							},
							remoteAddress: "127.0.0.1",
						})
					).status,
				).toBe(200);
			} finally {
				dual.close();
			}

			// 6. startUiServer exposes generatedToken programmatically on loopback --supervisor
			const srv = await startUiServer(store, { host: "127.0.0.1", port: 0, supervisor: true });
			try {
				expect(srv.generatedToken).toMatch(/^[a-f0-9]{48}$/);
			} finally {
				await srv.close();
			}

			// 7. IPv6 loopback (--host ::1), malformed URL -> 400, PATCH on POST-only route -> 405,
			//    logout respects Tailscale+token & sets Secure, and socket with missing remoteAddress fails closed!
			const v6Handler = createUiHandler(store, { host: "::1", supervisor: true, allowUnauthenticatedLocal: true });
			try {
				expect((await invokeUi(v6Handler, "/api/snapshot", { headers: { Host: "[::1]:4173" } })).status).toBe(200);
				expect((await invokeUi(v6Handler, "http://[::1", { headers: { Host: "[::1]:4173" } })).status).toBe(400);
				expect(
					(
						await invokeUi(v6Handler, "/api/send", {
							method: "PATCH",
							headers: { Host: "[::1]:4173", "Content-Type": "application/json" },
							body: JSON.stringify({ to: "all", kind: "note", text: "wrong verb" }),
						})
					).status,
				).toBe(405);
			} finally {
				v6Handler.close();
			}

			const dualLogout = createUiHandler(store, {
				host: "127.0.0.1",
				supervisor: true,
				trustTailscale: true,
				allowUsers: ["dan@example.com"],
				token: "logout-secret",
			});
			try {
				// POST /api/logout without Tailscale header rejected (401)
				expect(
					(
						await invokeUi(dualLogout, "/api/logout", {
							method: "POST",
							headers: { Host: "hades.tailnet.ts.net", "Content-Type": "application/json" },
							remoteAddress: "127.0.0.1",
						})
					).status,
				).toBe(401);
				// POST /api/logout with valid Tailscale header succeeds and mirrors Secure flag
				const loOk = await invokeUi(dualLogout, "/api/logout", {
					method: "POST",
					headers: {
						Host: "hades.tailnet.ts.net",
						"Tailscale-User-Login": "dan@example.com",
						"Content-Type": "application/json",
					},
					remoteAddress: "127.0.0.1",
				});
				expect(loOk.status).toBe(200);
				expect(loOk.headers["set-cookie"]).toContain("Secure");
				// Real socket with undefined remoteAddress (post-RST) fails CLOSED (401)!
				const rstReq = Readable.from([]) as unknown as IncomingMessage;
				rstReq.method = "GET";
				rstReq.url = "/api/snapshot";
				rstReq.headers = {
					host: "hades.tailnet.ts.net",
					"tailscale-user-login": "dan@example.com",
					authorization: "Bearer logout-secret",
				};
				(rstReq as unknown as { socket: { remoteAddress?: string } }).socket = { remoteAddress: undefined };
				let rstStatus = 0;
				const rstRes = {
					writeHead(code: number) {
						rstStatus = code;
						return this;
					},
					write() {
						return true;
					},
					end() {},
				};
				await dualLogout.handleRequest(rstReq, rstRes as unknown as ServerResponse);
				expect(rstStatus).toBe(401);
			} finally {
				dualLogout.close();
			}
		} finally {
			await store.close();
		}
	});
});
