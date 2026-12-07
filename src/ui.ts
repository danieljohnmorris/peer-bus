/**
 * Zero-dependency local Web Inspector (`peer-bus ui`) built on `node:http` + SSE.
 *
 * Security invariants:
 *   - Defaults strictly to `127.0.0.1`; refuses non-loopback `--host` unless `--allow-remote`
 *   - DNS-rebinding defense: rejects non-loopback `Host` headers with `403` (unless `--allow-remote`)
 *   - Read-only (`GET` / `HEAD` only; all other methods return `405`)
 *   - Strict CSP (`script-src 'self'`, `style-src 'self'`, no inline scripts or inline `style` attrs)
 *   - DOM rendering exclusively via `createElement` + `textContent` + `classList` (zero XSS)
 *   - Zero store queries while zero SSE browser clients are connected (protects Neon idle suspend)
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { INLINE_IMAGE_MIMES, sanitizeAttachmentName } from "./attachments.ts";
import {
	BusError,
	parseLabelPairs,
	taskEffectiveState,
	type BusStore,
	type MessageFilter,
	type TaskFilterStatus,
} from "./store/index.ts";

export interface UiServerOptions {
	host?: string;
	port?: number;
	allowRemote?: boolean;
	pollIntervalMs?: number;
}

export interface UiServerHandle {
	server: Server;
	host: string;
	port: number;
	url: string;
	close(): Promise<void>;
}

export interface UiRequestHandler {
	handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
	activeClientCount(): number;
	close(): void;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const LOOPBACK_HOST_HEADER_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy":
		"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'",
};

export function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>peer-bus inspector</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="brand-name">peer-bus</span>
      <span id="backend-badge" class="badge">-</span>
      <span id="sse-dot" class="status-pill status-connecting">connecting</span>
    </div>
    <div class="summary-stats" id="summary-stats"></div>
    <button type="button" id="theme-toggle" class="btn-ghost" aria-label="Toggle theme">Theme</button>
  </header>

  <nav class="mobile-tabs" aria-label="Views">
    <button type="button" class="tab-btn active" data-tab="messages">Messages</button>
    <button type="button" class="tab-btn" data-tab="tasks">Tasks</button>
    <button type="button" class="tab-btn" data-tab="scheduled">Scheduled</button>
    <button type="button" class="tab-btn mobile-only" data-tab="roster">Roster</button>
  </nav>

  <div class="layout">
    <aside class="sidebar" id="sidebar-panel">
      <section class="panel">
        <div class="panel-head">
          <h2>Live Roster</h2>
          <span id="roster-count" class="muted">0</span>
        </div>
        <div id="roster-list" class="stack"></div>
      </section>
      <section class="panel">
        <div class="panel-head">
          <h2>Channels</h2>
          <button type="button" id="clear-channel" class="btn-link hidden">All</button>
        </div>
        <div id="channel-list" class="channel-pills"></div>
      </section>
    </aside>

    <main class="main-pane">
      <section id="view-messages" class="view">
        <form id="filter-form" class="filter-bar">
          <input id="filter-channel" type="search" placeholder="channel (e.g. auth)" autocomplete="off">
          <input id="filter-label" type="search" placeholder="label (k=v)" autocomplete="off">
          <input id="filter-search" type="search" placeholder="search messages..." autocomplete="off">
          <button type="submit" class="btn-primary">Filter</button>
          <button type="button" id="filter-reset" class="btn-ghost">Reset</button>
        </form>
        <div class="messages-grid">
          <div id="message-list" class="stack"></div>
          <aside id="thread-drawer" class="panel thread-drawer hidden">
            <div class="panel-head">
              <h2 id="thread-title">Thread</h2>
              <button type="button" id="thread-close" class="btn-ghost">Close</button>
            </div>
            <div id="thread-messages" class="stack"></div>
          </aside>
        </div>
      </section>

      <section id="view-tasks" class="view hidden">
        <div class="panel-head">
          <h2>Task Board</h2>
          <span id="task-summary" class="muted">0 tasks</span>
        </div>
        <div id="approval-strip" class="approval-strip hidden"></div>
        <div id="task-board" class="task-board"></div>
      </section>

      <section id="view-scheduled" class="view hidden">
        <div class="panel-head">
          <h2>Scheduled Queue</h2>
          <span id="scheduled-count" class="muted">0</span>
        </div>
        <div id="scheduled-list" class="stack"></div>
      </section>

      <section id="view-roster" class="view hidden">
        <div class="panel-head">
          <h2>Live Roster</h2>
        </div>
        <div id="mobile-roster-list" class="stack"></div>
      </section>
    </main>
  </div>
  <script src="/app.js" defer></script>
</body>
</html>
`;

const APP_CSS = `:root {
  --bg: #0f1115;
  --surface: #171a21;
  --surface-2: #1f2430;
  --border: #2a3040;
  --text: #e6e9ef;
  --muted: #939db3;
  --accent: #6ea8fe;
  --ok: #3fb950;
  --warn: #d29922;
  --err: #f85149;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
:root.light {
  --bg: #f6f7f9;
  --surface: #ffffff;
  --surface-2: #eef1f6;
  --border: #d5dce6;
  --text: #1b2230;
  --muted: #5a6578;
  --accent: #1d5fd6;
  --ok: #1a7f37;
  --warn: #9a6700;
  --err: #cf222e;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.45;
  overflow-x: hidden;
}
.hidden { display: none !important; }
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 16px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.brand { display: flex; align-items: center; gap: 8px; }
.brand-name { font-family: var(--mono); font-weight: 700; font-size: 15px; }
.summary-stats { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: var(--muted); }
.badge, .status-pill, .pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-family: var(--mono);
  font-size: 11px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--text);
  max-width: 100%;
  overflow-wrap: anywhere;
}
.status-live { border-color: var(--ok); color: var(--ok); }
.status-connecting { border-color: var(--warn); color: var(--warn); }
.status-error { border-color: var(--err); color: var(--err); }
.state-working, .state-claimed { border-color: var(--warn); color: var(--warn); }
.state-idle, .state-ready, .state-completed { border-color: var(--ok); color: var(--ok); }
.state-blocked, .state-failed { border-color: var(--err); color: var(--err); }
.mobile-tabs {
  display: flex;
  gap: 6px;
  padding: 8px 16px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
}
.tab-btn, .btn-primary, .btn-ghost, .btn-link {
  font: inherit;
  cursor: pointer;
  border-radius: 6px;
  padding: 6px 10px;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
}
.tab-btn.active, .btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.btn-ghost { background: transparent; }
.btn-link { background: transparent; border: none; color: var(--accent); padding: 2px 4px; font-size: 12px; }
.mobile-only { display: none; }
.layout {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  gap: 16px;
  padding: 16px;
  max-width: 1480px;
  margin: 0 auto;
}
.sidebar { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.main-pane { min-width: 0; }
.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px;
  min-width: 0;
}
.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.panel-head h2 { margin: 0; font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.muted { color: var(--muted); font-size: 12px; }
.stack { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.card {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 10px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 6px;
  font-size: 12px;
}
.card-title { font-weight: 600; font-family: var(--mono); }
.card-body { white-space: pre-wrap; word-break: break-word; font-family: var(--mono); font-size: 12.5px; margin: 0; }
.pill-row { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.channel-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.channel-btn { cursor: pointer; }
.channel-btn.active { border-color: var(--accent); color: var(--accent); }
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.filter-bar input {
  flex: 1 1 140px;
  min-width: 0;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font: inherit;
}
.messages-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.messages-grid.with-thread { grid-template-columns: minmax(0, 1fr) 380px; }
.task-board {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.task-col {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  min-width: 0;
}
.task-col h3 { margin: 0 0 8px 0; font-size: 12px; text-transform: uppercase; color: var(--muted); }
.approval-strip {
  background: rgba(245, 158, 11, 0.08);
  border: 1px solid rgba(245, 158, 11, 0.45);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 12px;
}
.approval-strip h3 { margin: 0 0 8px 0; font-size: 12px; text-transform: uppercase; color: #f59e0b; letter-spacing: 0.04em; }
.state-waiting_human { border-color: rgba(245, 158, 11, 0.65); color: #f59e0b; }
.attach-preview { max-width: 240px; max-height: 160px; border-radius: 4px; margin-top: 6px; display: block; border: 1px solid var(--border); }
.attach-link { color: var(--accent); font-family: var(--mono); font-size: 12px; text-decoration: none; }
.attach-link:hover { text-decoration: underline; }
@media (max-width: 1080px) {
  .task-board { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .messages-grid.with-thread { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 760px) {
  .layout { grid-template-columns: minmax(0, 1fr); padding: 10px; }
  .sidebar { display: none; }
  .mobile-only { display: inline-flex; }
  .task-board { grid-template-columns: minmax(0, 1fr); }
}
`;

const APP_JS = String.raw`(() => {
  const state = {
    tab: "messages",
    channel: "",
    label: "",
    search: "",
    openThreadId: null,
    snapshot: null,
  };

  const el = (id) => document.getElementById(id);
  const mk = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  function applyTheme(mode) {
    document.documentElement.classList.toggle("light", mode === "light");
    try { localStorage.setItem("peer-bus-theme", mode); } catch {}
  }
  try {
    const saved = localStorage.getItem("peer-bus-theme");
    if (saved === "light") applyTheme("light");
  } catch {}
  el("theme-toggle").addEventListener("click", () => {
    const isLight = document.documentElement.classList.contains("light");
    applyTheme(isLight ? "dark" : "light");
  });

  function setTab(next) {
    state.tab = next;
    for (const btn of document.querySelectorAll(".tab-btn")) {
      btn.classList.toggle("active", btn.dataset.tab === next);
    }
    for (const name of ["messages", "tasks", "scheduled", "roster"]) {
      el("view-" + name).classList.toggle("hidden", name !== next);
    }
  }
  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.addEventListener("click", () => setTab(btn.dataset.tab));
  }

  function formatCountdown(iso) {
    if (!iso) return "-";
    const rem = Math.floor((Date.parse(iso) - Date.now()) / 1000);
    if (!Number.isFinite(rem)) return "-";
    if (rem <= 0) return "expired";
    if (rem < 60) return rem + "s left";
    const m = Math.floor(rem / 60);
    const s = rem % 60;
    if (m < 60) return m + "m " + s + "s left";
    const h = Math.floor(m / 60);
    return h + "h " + (m % 60) + "m left";
  }

  function formatTs(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().replace("T", " ").slice(0, 19);
  }

  function renderRosterInto(container, sessions) {
    container.replaceChildren();
    if (!sessions || sessions.length === 0) {
      container.appendChild(mk("div", "muted", "No live sessions."));
      return;
    }
    for (const s of sessions) {
      const card = mk("div", "card");
      const head = mk("div", "card-head");
      head.appendChild(mk("span", "card-title", s.name));
      head.appendChild(mk("span", "pill state-" + (s.status || "idle"), s.status || "idle"));
      card.appendChild(head);
      const pills = mk("div", "pill-row");
      if (s.agent) pills.appendChild(mk("span", "pill", s.agent));
      if (s.model) pills.appendChild(mk("span", "pill", s.model));
      pills.appendChild(mk("span", "pill", s.host));
      pills.appendChild(mk("span", "pill", (s.age_seconds ?? 0) + "s ago"));
      if (Array.isArray(s.channels) && s.channels.length) {
        pills.appendChild(mk("span", "pill", "sub:" + s.channels.map((c) => "#" + c).join(",")));
      }
      card.appendChild(pills);
      if (s.label || s.activity) {
        card.appendChild(mk("div", "muted", s.label || s.activity));
      }
      container.appendChild(card);
    }
  }

  function renderChannels(channels) {
    const box = el("channel-list");
    box.replaceChildren();
    el("clear-channel").classList.toggle("hidden", !state.channel);
    if (!channels || channels.length === 0) {
      box.appendChild(mk("div", "muted", "No channels yet."));
      return;
    }
    for (const c of channels) {
      const btn = mk("button", "pill channel-btn" + (state.channel === c.channel ? " active" : ""), "#" + c.channel + " (" + c.count + ")");
      btn.type = "button";
      btn.addEventListener("click", () => {
        state.channel = state.channel === c.channel ? "" : c.channel;
        el("filter-channel").value = state.channel;
        setTab("messages");
        void loadSnapshot();
      });
      box.appendChild(btn);
    }
  }

  function renderMessageCard(m, reactionsMap, showThreadBtn) {
    const card = mk("div", "card");
    const head = mk("div", "card-head");
    const dest = m.to_id ? m.to_id : (m.channel ? "#" + m.channel : "all");
    head.appendChild(mk("span", "card-title", "#" + m.id + " " + m.kind + " " + m.from_name + " -> " + dest));
    head.appendChild(mk("span", "muted", formatTs(m.ts)));
    card.appendChild(head);
    card.appendChild(mk("pre", "card-body", m.text));

    const pills = mk("div", "pill-row");
    if (m.channel && m.to_id) pills.appendChild(mk("span", "pill", "#" + m.channel));
    if (m.reply_to) pills.appendChild(mk("span", "pill", "reply #" + m.reply_to));
    if (m.labels) {
      for (const [k, v] of Object.entries(m.labels)) {
        pills.appendChild(mk("span", "pill", k + "=" + v));
      }
    }
    const rx = reactionsMap && reactionsMap[String(m.id)];
    if (Array.isArray(rx) && rx.length > 0) {
      const counts = new Map();
      for (const r of rx) counts.set(r.reaction, (counts.get(r.reaction) || 0) + 1);
      for (const [sym, n] of counts.entries()) {
        pills.appendChild(mk("span", "pill", sym + " " + n));
      }
    }
    if (showThreadBtn) {
      const rootId = m.thread_id || m.id;
      const btn = mk("button", "btn-link", "View thread #" + rootId);
      btn.type = "button";
      btn.addEventListener("click", () => void openThread(rootId));
      pills.appendChild(btn);
    }
    if (pills.childNodes.length > 0) card.appendChild(pills);

    const attachments = m.meta && Array.isArray(m.meta.attachments) ? m.meta.attachments : [];
    for (let idx = 0; idx < attachments.length; idx++) {
      const att = attachments[idx];
      const url = "/api/attachment/" + encodeURIComponent(String(m.id)) + "/" + idx;
      const link = mk("a", "attach-link", "[attachment #" + idx + "] " + att.name + " (" + att.size + " B, " + att.mime + ")");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      card.appendChild(link);
      if (/^image\/(png|jpeg|webp|gif)$/i.test(att.mime || "")) {
        const img = mk("img", "attach-preview");
        img.src = url;
        img.alt = att.name || "attachment";
        card.appendChild(img);
      }
    }
    return card;
  }

  function renderMessages(messages, reactionsMap) {
    const list = el("message-list");
    list.replaceChildren();
    if (!messages || messages.length === 0) {
      list.appendChild(mk("div", "muted", "No matching messages."));
      return;
    }
    for (const m of messages) {
      list.appendChild(renderMessageCard(m, reactionsMap, true));
    }
  }

  async function openThread(id) {
    state.openThreadId = id;
    const res = await fetch("/api/thread/" + encodeURIComponent(String(id)));
    if (!res.ok) return;
    const data = await res.json();
    el("thread-title").textContent = "Thread #" + data.root_id + " (" + data.messages.length + ")";
    const box = el("thread-messages");
    box.replaceChildren();
    for (const m of data.messages) {
      box.appendChild(renderMessageCard(m, data.reactions || {}, false));
    }
    el("thread-drawer").classList.remove("hidden");
    document.querySelector(".messages-grid").classList.add("with-thread");
  }

  el("thread-close").addEventListener("click", () => {
    state.openThreadId = null;
    el("thread-drawer").classList.add("hidden");
    document.querySelector(".messages-grid").classList.remove("with-thread");
  });

  function renderTasks(tasks) {
    const board = el("task-board");
    const strip = el("approval-strip");
    board.replaceChildren();
    if (strip) strip.replaceChildren();
    const list = tasks || [];
    el("task-summary").textContent = list.length + " task(s)";
    const waitingHuman = [];
    const buckets = [
      { key: "ready", title: "Ready", items: [] },
      { key: "claimed", title: "Claimed", items: [] },
      { key: "blocked", title: "Blocked", items: [] },
      { key: "done", title: "Completed / Failed / Cancelled", items: [] },
    ];
    for (const t of list) {
      const eff = t.effective_state || t.status;
      if (eff === "waiting_human") waitingHuman.push(t);
      else if (eff === "ready") buckets[0].items.push(t);
      else if (eff === "claimed") buckets[1].items.push(t);
      else if (eff === "blocked") buckets[2].items.push(t);
      else buckets[3].items.push(t);
    }
    if (strip) {
      if (waitingHuman.length === 0) {
        strip.classList.add("hidden");
      } else {
        strip.classList.remove("hidden");
        strip.appendChild(mk("h3", "", "Awaiting Human Approval (" + waitingHuman.length + ")"));
        const wStack = mk("div", "stack");
        for (const t of waitingHuman) {
          const card = mk("div", "card");
          const head = mk("div", "card-head");
          head.appendChild(mk("span", "card-title", "#" + t.id + " " + t.title));
          head.appendChild(mk("span", "pill state-waiting_human", "waiting_human"));
          card.appendChild(head);
          const pills = mk("div", "pill-row");
          pills.appendChild(mk("span", "pill", "ep:" + t.epoch));
          if (t.claimed_by_name || t.claimed_by_id) {
            pills.appendChild(mk("span", "pill", "by " + (t.claimed_by_name || t.claimed_by_id)));
          }
          if (t.channel) pills.appendChild(mk("span", "pill", "#" + t.channel));
          card.appendChild(pills);
          const prompt = t.meta && t.meta.approval && typeof t.meta.approval.prompt === "string" ? t.meta.approval.prompt : "";
          if (prompt) card.appendChild(mk("pre", "card-body", prompt));
          wStack.appendChild(card);
        }
        strip.appendChild(wStack);
      }
    }
    for (const b of buckets) {
      const col = mk("div", "task-col");
      col.appendChild(mk("h3", "", b.title + " (" + b.items.length + ")"));
      const stack = mk("div", "stack");
      if (b.items.length === 0) {
        stack.appendChild(mk("div", "muted", "None"));
      }
      for (const t of b.items) {
        const eff = t.effective_state || t.status;
        const card = mk("div", "card");
        const head = mk("div", "card-head");
        head.appendChild(mk("span", "card-title", "#" + t.id + " " + t.title));
        head.appendChild(mk("span", "pill state-" + eff, eff));
        card.appendChild(head);
        const pills = mk("div", "pill-row");
        pills.appendChild(mk("span", "pill", "ep:" + t.epoch));
        if (t.channel) pills.appendChild(mk("span", "pill", "#" + t.channel));
        if (eff === "claimed") {
          pills.appendChild(mk("span", "pill", "by " + (t.claimed_by_name || t.claimed_by_id)));
          const timer = mk("span", "pill lease-timer", formatCountdown(t.lease_expires_at));
          timer.dataset.expires = t.lease_expires_at || "";
          pills.appendChild(timer);
        }
        if (Array.isArray(t.needs) && t.needs.length) {
          pills.appendChild(mk("span", "pill", "needs:" + t.needs.map((n) => "#" + n).join(",")));
        }
        if (t.labels) {
          for (const [k, v] of Object.entries(t.labels)) {
            pills.appendChild(mk("span", "pill", k + "=" + v));
          }
        }
        card.appendChild(pills);
        if (t.result) card.appendChild(mk("pre", "card-body", t.result));
        stack.appendChild(card);
      }
      col.appendChild(stack);
      board.appendChild(col);
    }
  }

  function renderScheduled(scheduled) {
    const box = el("scheduled-list");
    box.replaceChildren();
    const list = scheduled || [];
    el("scheduled-count").textContent = String(list.length);
    if (list.length === 0) {
      box.appendChild(mk("div", "muted", "No pending scheduled messages."));
      return;
    }
    for (const s of list) {
      const card = mk("div", "card");
      const head = mk("div", "card-head");
      head.appendChild(mk("span", "card-title", "#" + s.id + " " + s.kind + " " + s.from_name + " -> " + s.to_ref));
      head.appendChild(mk("span", "pill", formatTs(s.deliver_at)));
      card.appendChild(head);
      card.appendChild(mk("pre", "card-body", s.text));
      box.appendChild(card);
    }
  }

  function renderSnapshot(data) {
    state.snapshot = data;
    el("backend-badge").textContent = data.backend || "-";
    const statsEl = el("summary-stats");
    statsEl.replaceChildren(
      mk("span", "badge", "sessions: " + (data.sessions ? data.sessions.length : 0)),
      mk("span", "badge", "tasks: " + (data.tasks ? data.tasks.length : 0)),
      mk("span", "badge", "scheduled: " + (data.scheduled ? data.scheduled.length : 0)),
    );
    el("roster-count").textContent = String(data.sessions ? data.sessions.length : 0);
    renderRosterInto(el("roster-list"), data.sessions);
    renderRosterInto(el("mobile-roster-list"), data.sessions);
    renderChannels(data.channels);
    renderMessages(data.messages, data.reactions || {});
    renderTasks(data.tasks);
    renderScheduled(data.scheduled);
  }

  async function loadSnapshot() {
    const params = new URLSearchParams();
    if (state.channel) params.set("channel", state.channel);
    if (state.label) params.append("label", state.label);
    if (state.search) params.set("search", state.search);
    const qs = params.toString();
    const res = await fetch("/api/snapshot" + (qs ? "?" + qs : ""));
    if (!res.ok) return;
    const data = await res.json();
    renderSnapshot(data);
    if (state.openThreadId !== null) {
      void openThread(state.openThreadId);
    }
  }

  el("filter-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    state.channel = el("filter-channel").value.trim();
    state.label = el("filter-label").value.trim();
    state.search = el("filter-search").value.trim();
    void loadSnapshot();
  });
  el("filter-reset").addEventListener("click", () => {
    state.channel = "";
    state.label = "";
    state.search = "";
    el("filter-channel").value = "";
    el("filter-label").value = "";
    el("filter-search").value = "";
    void loadSnapshot();
  });
  el("clear-channel").addEventListener("click", () => {
    state.channel = "";
    el("filter-channel").value = "";
    void loadSnapshot();
  });

  setInterval(() => {
    for (const node of document.querySelectorAll(".lease-timer")) {
      node.textContent = formatCountdown(node.dataset.expires);
    }
  }, 1000);

  function connectSse() {
    const dot = el("sse-dot");
    const es = new EventSource("/api/events");
    es.onopen = () => {
      dot.textContent = "live";
      dot.className = "status-pill status-live";
    };
    es.addEventListener("changed", () => {
      void loadSnapshot();
    });
    es.onerror = () => {
      dot.textContent = "reconnecting";
      dot.className = "status-pill status-connecting";
    };
  }

  void loadSnapshot();
  connectSse();
})();
`;

async function computeSnapshot(store: BusStore, url: URL) {
	await store.materializeDue();
	const channel = url.searchParams.get("channel")?.trim() || undefined;
	const labelParams = url.searchParams
		.getAll("label")
		.map((s) => s.trim())
		.filter(Boolean);
	const labels = labelParams.length > 0 ? parseLabelPairs(labelParams) : undefined;
	const search = url.searchParams.get("search")?.trim() || undefined;
	const taskStatus = (url.searchParams.get("task_status")?.trim() || "all") as TaskFilterStatus;
	const rawLimit = Number(url.searchParams.get("limit") ?? 100);
	const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.round(rawLimit))) : 100;

	const filter: MessageFilter = { channel, labels, search };
	const [stats, sessions, channels, messages, allTasks, scheduled] = await Promise.all([
		store.stats(),
		store.listSessions(100),
		store.listChannels(),
		store.listMessages(limit, filter),
		store.listTasks({ status: "all", limit: 500 }),
		store.listScheduled({ status: "pending", limit: 100 }),
	]);
	const nowMs = Date.now();
	const byId = new Map(allTasks.map((t) => [t.id, t]));
	const filteredTasks =
		taskStatus === "all"
			? allTasks
			: await store.listTasks({ status: taskStatus, channel, labels, limit: 500, nowMs });
	const tasks = filteredTasks.map((t) => ({
		...t,
		effective_state: taskEffectiveState(t, byId, nowMs),
	}));
	const reactions = await store.listReactions(messages.map((m) => m.id));

	const revSource = JSON.stringify({
		s: sessions.map((x) => [x.id, x.status, x.label, x.channels]),
		m: messages.map((x) => [x.id, x.labels ?? {}]),
		r: reactions,
		t: allTasks.map((x) => [x.id, x.status, x.epoch, x.updated_at]),
		sc: scheduled.map((x) => [x.id, x.status, x.deliver_at]),
	});
	const rev = createHash("sha1").update(revSource).digest("hex").slice(0, 12);

	return {
		ts: new Date(nowMs).toISOString(),
		rev,
		backend: store.kind,
		stats,
		sessions,
		channels,
		messages,
		tasks,
		scheduled,
		reactions,
	};
}

async function computeLightweightRevision(store: BusStore): Promise<string> {
	await store.materializeDue();
	const [stats, sessions, messages, tasks, scheduled] = await Promise.all([
		store.stats(),
		store.listSessions(100),
		store.listMessages(50),
		store.listTasks({ status: "all", limit: 200 }),
		store.listScheduled({ status: "pending", limit: 100 }),
	]);
	const reactions = await store.listReactions(messages.map((m) => m.id));
	const src = JSON.stringify({
		stats,
		s: sessions.map((x) => [x.id, x.status, x.label, x.channels]),
		m: messages.map((x) => [x.id, x.labels ?? {}]),
		r: reactions,
		t: tasks.map((x) => [x.id, x.status, x.epoch, x.updated_at]),
		sc: scheduled.map((x) => [x.id, x.status, x.deliver_at]),
	});
	return createHash("sha1").update(src).digest("hex").slice(0, 12);
}

function sendResponse(
	res: ServerResponse,
	status: number,
	contentType: string,
	body: string | Buffer,
	extraHeaders: Record<string, string> = {},
	headOnly = false,
): void {
	res.writeHead(status, {
		...SECURITY_HEADERS,
		"Content-Type": contentType,
		...extraHeaders,
	});
	if (headOnly) res.end();
	else res.end(body);
}

export function createUiHandler(store: BusStore, options: UiServerOptions = {}): UiRequestHandler {
	const host = (options.host ?? "127.0.0.1").trim();
	const allowRemote = Boolean(options.allowRemote);
	const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1500);

	const sseClients = new Set<ServerResponse>();
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
	let lastRev = "";
	let polling = false;

	const stopSseTimersIfEmpty = () => {
		if (sseClients.size > 0) return;
		if (pollTimer) {
			clearInterval(pollTimer);
			pollTimer = null;
		}
		if (keepaliveTimer) {
			clearInterval(keepaliveTimer);
			keepaliveTimer = null;
		}
	};

	const startSseTimersIfNeeded = () => {
		if (sseClients.size === 0 || pollTimer) return;
		pollTimer = setInterval(() => {
			if (sseClients.size === 0 || polling) return;
			polling = true;
			void computeLightweightRevision(store)
				.then((rev) => {
					if (rev !== lastRev) {
						lastRev = rev;
						const frame = `event: changed\ndata: ${JSON.stringify({ rev })}\n\n`;
						for (const client of sseClients) {
							try {
								client.write(frame);
							} catch {
								sseClients.delete(client);
							}
						}
						stopSseTimersIfEmpty();
					}
				})
				.catch(() => {
					// transient store error
				})
				.finally(() => {
					polling = false;
				});
		}, pollIntervalMs);
		pollTimer.unref?.();

		keepaliveTimer = setInterval(() => {
			for (const client of sseClients) {
				try {
					client.write(": keepalive\n\n");
				} catch {
					sseClients.delete(client);
				}
			}
			stopSseTimersIfEmpty();
		}, 15_000);
		keepaliveTimer.unref?.();
	};

	const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const method = (req.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "HEAD") {
			sendResponse(res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "Method Not Allowed" }), {
				Allow: "GET, HEAD",
			});
			return;
		}
		if (!allowRemote) {
			const hostHeader = String(req.headers.host ?? "").trim();
			if (hostHeader && !LOOPBACK_HOST_HEADER_RE.test(hostHeader)) {
				sendResponse(res, 403, "application/json; charset=utf-8", JSON.stringify({ error: "Forbidden Host header" }));
				return;
			}
		}

		const headOnly = method === "HEAD";
		const url = new URL(req.url ?? "/", `http://${host}`);
		const pathname = url.pathname;

		try {
			if (pathname === "/" || pathname === "/index.html") {
				sendResponse(res, 200, "text/html; charset=utf-8", INDEX_HTML, { "Cache-Control": "no-store" }, headOnly);
				return;
			}
			if (pathname === "/favicon.ico") {
				res.writeHead(204, { ...SECURITY_HEADERS, "Cache-Control": "public, max-age=86400" });
				res.end();
				return;
			}
			if (pathname === "/app.css") {
				sendResponse(res, 200, "text/css; charset=utf-8", APP_CSS, { "Cache-Control": "no-store" }, headOnly);
				return;
			}
			if (pathname === "/app.js") {
				sendResponse(
					res,
					200,
					"application/javascript; charset=utf-8",
					APP_JS,
					{ "Cache-Control": "no-store" },
					headOnly,
				);
				return;
			}
			if (pathname === "/api/snapshot") {
				const snap = await computeSnapshot(store, url);
				sendResponse(
					res,
					200,
					"application/json; charset=utf-8",
					JSON.stringify(snap),
					{ "Cache-Control": "no-store" },
					headOnly,
				);
				return;
			}
			const threadMatch = /^\/api\/thread\/([^/]+)$/.exec(pathname);
			if (threadMatch) {
				const rawId = threadMatch[1]!;
				if (!/^\d+$/.test(rawId)) {
					sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "invalid thread id" }));
					return;
				}
				const id = Number(rawId);
				const messages = await store.getThread(id);
				if (messages.length === 0) {
					sendResponse(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: `no thread #${id}` }));
					return;
				}
				const rootId = messages[0]!.thread_id ?? messages[0]!.id;
				const reactions = await store.listReactions(messages.map((m) => m.id));
				sendResponse(
					res,
					200,
					"application/json; charset=utf-8",
					JSON.stringify({ root_id: rootId, messages, reactions }),
					{ "Cache-Control": "no-store" },
					headOnly,
				);
				return;
			}
			const attachMatch = /^\/api\/attachment\/([^/]+)\/([^/]+)$/.exec(pathname);
			if (attachMatch) {
				const rawMsgId = attachMatch[1]!;
				const rawIdx = attachMatch[2]!;
				if (!/^\d+$/.test(rawMsgId) || !/^\d+$/.test(rawIdx)) {
					sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "invalid attachment route" }));
					return;
				}
				const msgId = Number(rawMsgId);
				const idx = Number(rawIdx);
				const loaded = await store.getAttachmentData(msgId, idx);
				if (!loaded) {
					sendResponse(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "attachment not found" }));
					return;
				}
				const safeName = sanitizeAttachmentName(loaded.meta.name);
				const mime = loaded.meta.mime.toLowerCase();
				const isSafeInlineRaster = INLINE_IMAGE_MIMES.has(mime);
				const disposition = isSafeInlineRaster
					? `inline; filename="${safeName}"`
					: `attachment; filename="${safeName}"`;
				sendResponse(
					res,
					200,
					loaded.meta.mime,
					loaded.data,
					{
						"Content-Disposition": disposition,
						"Cache-Control": "private, max-age=60",
					},
					headOnly,
				);
				return;
			}
			if (pathname === "/api/events") {
				res.writeHead(200, {
					...SECURITY_HEADERS,
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache",
					Connection: "keep-alive",
				});
				if (headOnly) {
					res.end();
					return;
				}
				sseClients.add(res);
				const rev = await computeLightweightRevision(store);
				lastRev = rev;
				res.write(`event: ready\ndata: ${JSON.stringify({ rev })}\n\n`);
				startSseTimersIfNeeded();
				req.on("close", () => {
					sseClients.delete(res);
					stopSseTimersIfEmpty();
				});
				return;
			}
			sendResponse(res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Not Found" }));
		} catch (error) {
			const status = error instanceof BusError ? 400 : 500;
			sendResponse(
				res,
				status,
				"application/json; charset=utf-8",
				JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
			);
		}
	};

	return {
		handleRequest,
		activeClientCount: () => sseClients.size,
		close() {
			for (const client of sseClients) {
				try {
					client.end();
				} catch {
					// ignore
				}
			}
			sseClients.clear();
			stopSseTimersIfEmpty();
		},
	};
}

export async function startUiServer(store: BusStore, options: UiServerOptions = {}): Promise<UiServerHandle> {
	const host = (options.host ?? "127.0.0.1").trim();
	const port = options.port ?? 4173;
	const allowRemote = Boolean(options.allowRemote);

	if (!isLoopbackHost(host) && !allowRemote) {
		throw new BusError(
			"validation_error",
			`refusing to bind peer-bus ui to non-loopback host '${host}' without --allow-remote (default is 127.0.0.1)`,
		);
	}
	if (!isLoopbackHost(host) && allowRemote) {
		process.stderr.write(
			`peer-bus: warning: binding read-only UI to non-loopback host '${host}' (--allow-remote); peer-bus ui has no authentication\n`,
		);
	}

	const handler = createUiHandler(store, { ...options, host, allowRemote });
	const server = createServer((req, res) => {
		void handler.handleRequest(req, res);
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(port, host, () => {
			server.removeListener("error", rejectListen);
			resolveListen();
		});
	});

	const addr = server.address() as AddressInfo;
	const boundPort = addr.port;
	const displayHost = host.includes(":") ? `[${host}]` : host;
	const url = `http://${displayHost}:${boundPort}`;

	return {
		server,
		host,
		port: boundPort,
		url,
		async close() {
			handler.close();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}
