/**
 * Embedded zero-dependency Supervisor Console & Inspector assets for `peer-bus ui`.
 *
 * Security invariants:
 *   - Zero external URLs (`http://` / `https://`) anywhere in HTML, CSS, JS, or manifest
 *   - Zero inline scripts or inline `style="..."` attributes (strict `script-src 'self'` CSP)
 *   - Zero `innerHTML` usage in JS (strict `createElement` / `createElementNS` + `textContent`)
 */

export const MANIFEST_JSON = JSON.stringify(
	{
		name: "peer-bus Supervisor",
		short_name: "peer-bus",
		start_url: "/",
		display: "standalone",
		background_color: "#121418",
		theme_color: "#0d0f12",
		icons: [
			{
				src: "/icon.svg",
				sizes: "any",
				type: "image/svg+xml",
			},
		],
	},
	null,
	2,
);

export const ICON_SVG = `<svg viewBox="0 0 64 64" width="64" height="64" fill="none">
  <rect width="64" height="64" rx="14" fill="#0d0f12"/>
  <circle cx="20" cy="21" r="6" stroke="#6aa2ff" stroke-width="3.5"/>
  <circle cx="44" cy="21" r="6" stroke="#6aa2ff" stroke-width="3.5"/>
  <circle cx="32" cy="45" r="6" stroke="#4bc46f" stroke-width="3.5"/>
  <path d="M26 21h12M23 26.2l6.2 13.4M41 26.2l-6.2 13.4" stroke="#eff1f5" stroke-width="3" stroke-linecap="round"/>
</svg>
`;

export const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#0d0f12">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <title>peer-bus — Supervisor</title>
  <link rel="manifest" href="/manifest.json">
  <link rel="icon" href="/icon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <svg id="svg-defs" class="hidden" aria-hidden="true">
    <symbol id="ico-brand" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
      <circle cx="4" cy="4" r="2"/><circle cx="12" cy="4" r="2"/><circle cx="8" cy="12" r="2"/>
      <path d="M5.7 5.2 7.1 10.2M10.3 5.2 8.9 10.2M6 4h4"/>
    </symbol>
    <symbol id="ico-inbox" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
      <circle cx="8" cy="8" r="6"/><path d="M8 5v3.5M8 11h.01"/>
    </symbol>
    <symbol id="ico-apps" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
      <rect x="2" y="2.5" width="5" height="5" rx="1"/><rect x="9" y="2.5" width="5" height="5" rx="1"/>
      <rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/>
    </symbol>
    <symbol id="ico-tasks" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
      <rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M5.5 7.5 7 9l3.5-3.5"/>
    </symbol>
    <symbol id="ico-feed" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
      <path d="M2.5 4.5h11M2.5 8h7.5M2.5 11.5h9"/>
    </symbol>
    <symbol id="ico-clock" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
      <circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/>
    </symbol>
    <symbol id="ico-done" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6">
      <circle cx="8" cy="8" r="6"/><path d="M5.5 8.2 7.2 10 10.7 6.2"/>
    </symbol>
    <symbol id="ico-pause" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6">
      <circle cx="8" cy="8" r="6"/><path d="M6.5 5.8v4.4M9.5 5.8v4.4"/>
    </symbol>
    <symbol id="ico-active" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6">
      <circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="2.2" fill="currentColor"/>
    </symbol>
    <symbol id="ico-open" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
      <circle cx="8" cy="8" r="6"/>
    </symbol>
    <symbol id="ico-back" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
      <path d="M10 3.5 5.5 8 10 12.5"/>
    </symbol>
  </svg>

  <!-- Token Unlock Gate (shown only when server returns 401 token_required) -->
  <div id="auth-gate" class="auth-gate hidden" role="dialog" aria-modal="true" aria-labelledby="auth-title">
    <form id="auth-form" class="auth-panel">
      <div class="brand">
        <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-brand"></use></svg>
        <span id="auth-title">Unlock peer-bus Supervisor</span>
      </div>
      <p class="muted">Enter your supervisor token to start an authenticated session.</p>
      <input id="auth-token-input" class="field" type="password" autocomplete="current-password" placeholder="Supervisor token" required>
      <div id="auth-error" class="error-inline hidden"></div>
      <button type="submit" class="btn-primary btn-full">Unlock</button>
    </form>
  </div>

  <!-- Toast feedback -->
  <div id="toast" class="toast hidden" role="status" aria-live="polite"></div>

  <!-- Mobile top header -->
  <header class="m-header mobile-only" id="mobile-header">
    <button type="button" id="m-back-btn" class="m-back hidden">
      <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-back"></use></svg>
      <span>Sessions</span>
    </button>
    <span id="m-header-title" class="m-title">Inbox</span>
    <div class="m-header-right">
      <span id="m-conn-label" class="ts-link"><span id="m-sse-dot" class="dot dot-warn"></span><span id="m-conn-text">connecting</span></span>
      <button type="button" id="m-theme-toggle" class="ghost-btn btn-compact" aria-label="Toggle theme">Theme</button>
    </div>
  </header>

  <div class="app">
    <!-- Left Rail (Desktop) -->
    <aside class="rail" id="sidebar-panel">
      <div class="rail-top">
        <div class="brand">
          <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-brand"></use></svg>
          <span>peer-bus</span>
        </div>
        <span class="ts-link" id="conn-pill">
          <span id="sse-dot" class="dot dot-warn"></span>
          <span id="conn-host">connecting</span>
        </span>
      </div>

      <nav class="rail-nav" aria-label="Primary views">
        <button type="button" class="nav-item active" data-view="inbox">
          <span class="nav-left">
            <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-inbox"></use></svg>
            <span>Waiting on you</span>
          </span>
          <span id="nav-inbox-count" class="count">0</span>
        </button>
        <button type="button" class="nav-item" data-view="tasks">
          <span class="nav-left">
            <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-tasks"></use></svg>
            <span>Tasks</span>
          </span>
          <span id="nav-tasks-count" class="count">0</span>
        </button>
        <button type="button" class="nav-item" data-view="scheduled">
          <span class="nav-left">
            <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-clock"></use></svg>
            <span>Scheduled</span>
          </span>
          <span id="scheduled-count" class="count">0</span>
        </button>
        <button type="button" class="nav-item" data-view="messages">
          <span class="nav-left">
            <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-feed"></use></svg>
            <span>Feed &amp; threads</span>
          </span>
          <span id="nav-seq-count" class="count">#0</span>
        </button>
      </nav>

      <div class="rail-apps" aria-label="Live sessions">
        <div class="rail-section-head">
          <span class="rail-head-title"><span>Sessions</span><span id="roster-count" class="count">0</span></span>
          <span class="rail-group-toggle" role="group" aria-label="Group sessions by">
            <button type="button" id="group-by-status" class="mini-tab active" data-group="status">Status</button>
            <button type="button" id="group-by-app" class="mini-tab" data-group="app">Workspace</button>
          </span>
        </div>
        <div id="roster-list" class="app-groups"></div>
        <div class="rail-section-head rail-channels-head">
          <span>Channels</span>
          <button type="button" id="clear-channel" class="text-action hidden">All</button>
        </div>
        <div id="channel-list" class="channel-list"></div>
      </div>

      <div class="rail-foot">
        <span class="mono foot-meta">
          <span id="backend-badge">-</span>
          <span class="sep">·</span>
          <span id="mode-badge">read-only</span>
        </span>
        <button type="button" id="theme-toggle" class="ghost-btn btn-compact" aria-label="Toggle theme">Theme</button>
      </div>
    </aside>

    <!-- Main Workspace -->
    <main class="workspace">
      <header class="ws-header">
        <div id="ws-crumb" class="ws-crumb">
          <strong>Waiting on you</strong>
        </div>
        <div id="summary-stats" class="ws-actions">
          <button type="button" id="open-schedule-btn" class="ghost-btn hidden">Schedule</button>
          <button type="button" id="open-task-btn" class="ghost-btn hidden">New task</button>
        </div>
      </header>

      <!-- Inline Supervisor Action Drawer (Create Task / Schedule Message) -->
      <section id="action-drawer" class="action-drawer hidden" aria-label="Create action">
        <form id="new-task-form" class="drawer-form hidden">
          <div class="drawer-head">
            <strong>New task</strong>
            <button type="button" class="text-action drawer-close">Close</button>
          </div>
          <div class="drawer-row">
            <input id="new-task-title" class="field" type="text" placeholder="Task title (e.g. Wire unified API branch)" required>
            <input id="new-task-channel" class="field field-sm" type="text" placeholder="channel (optional)">
            <input id="new-task-needs" class="field field-sm" type="text" placeholder="needs IDs (e.g. 16,17)">
          </div>
          <div class="drawer-row">
            <input id="new-task-body" class="field" type="text" placeholder="Optional details…">
            <button type="submit" class="btn-primary">Create task</button>
          </div>
        </form>

        <form id="new-schedule-form" class="drawer-form hidden">
          <div class="drawer-head">
            <strong>Schedule message</strong>
            <button type="button" class="text-action drawer-close">Close</button>
          </div>
          <div class="drawer-row">
            <select id="sched-target" class="mode-select" aria-label="Schedule target"></select>
            <select id="sched-kind" class="mode-select" aria-label="Message kind">
              <option value="ask">ask</option>
              <option value="note">note</option>
              <option value="steer">steer</option>
            </select>
            <input id="sched-delay" class="field field-sm" type="number" min="5" max="2592000" value="900" aria-label="Delay in seconds">
          </div>
          <div class="drawer-row">
            <input id="sched-text" class="field" type="text" placeholder="Message to deliver after delay (seconds)…">
            <button type="submit" class="btn-primary">Schedule</button>
          </div>
        </form>
      </section>

      <div class="ws-scroll">
        <!-- VIEW: Waiting on you / Inbox -->
        <div id="view-inbox" class="ws-inner view">
          <section class="pulse-strip" id="fleet-pulse" aria-label="Fleet pulse">
            <button type="button" class="pulse-tile" id="pulse-agents-btn">
              <span class="pulse-label">Agents</span>
              <span class="pulse-val" id="pulse-agents-val">0</span>
              <span class="pulse-sub" id="pulse-agents-sub">0 working</span>
            </button>
            <button type="button" class="pulse-tile" id="pulse-nodes-btn">
              <span class="pulse-label">Nodes</span>
              <span class="pulse-val" id="pulse-nodes-val">0</span>
              <span class="pulse-sub" id="pulse-nodes-sub">local only</span>
            </button>
            <button type="button" class="pulse-tile" id="pulse-tasks-btn">
              <span class="pulse-label">Active tasks</span>
              <span class="pulse-val" id="pulse-tasks-val">0</span>
              <span class="pulse-sub" id="pulse-tasks-sub">all clear</span>
            </button>
          </section>

          <section class="section" id="inbox-attention-sec">
            <div class="section-head">
              <h1 class="section-title">Waiting on you</h1>
              <span id="inbox-attention-meta" class="section-meta">0 items</span>
            </div>
            <div id="approval-strip" class="stack"></div>
            <div id="inbox-errors" class="stack"></div>
            <div id="inbox-asks" class="stack"></div>
            <div id="inbox-stale" class="stack"></div>
            <div id="inbox-empty" class="empty-note hidden">Nothing waiting on you right now.</div>
          </section>

          <section class="section hidden" id="inbox-running-sec" aria-label="Running tasks">
            <div class="section-head">
              <h2 class="section-title">Running tasks</h2>
              <span id="inbox-running-meta" class="section-meta">0 running</span>
            </div>
            <div id="inbox-running-list" class="flat-list"></div>
          </section>

          <section class="section hidden" id="nodes-strip-sec" aria-label="Compute nodes">
            <div class="section-head">
              <h2 class="section-title">Nodes</h2>
              <span id="nodes-strip-meta" class="section-meta">0 online</span>
            </div>
            <div id="nodes-strip-list" class="nodes-grid"></div>
          </section>

          <section class="section">
            <div class="section-head">
              <h2 class="section-title">Live sessions by workspace</h2>
              <div class="section-head-right">
                <button type="button" id="inbox-toggle-idle" class="jv-pill hidden"></button>
                <span id="inbox-apps-meta" class="section-meta">0 live</span>
              </div>
            </div>
            <div id="inbox-apps-list" class="flat-list"></div>
          </section>
        </div>

        <!-- VIEW: Mobile Sessions List (<=760px Sessions tab) -->
        <div id="view-apps" class="ws-inner view hidden">
          <section class="section">
            <div class="section-head">
              <h1 class="section-title">Live sessions</h1>
              <span id="mobile-apps-meta" class="section-meta">0 live</span>
            </div>
            <div id="mobile-roster-list" class="app-groups"></div>
          </section>
        </div>

        <!-- VIEW: Session / App Detail -->
        <div id="view-detail" class="ws-inner view hidden">
          <div class="goal-head">
            <h1 id="detail-title" class="goal-title">-</h1>
            <div id="detail-meta" class="meta-strip"></div>
          </div>

          <div id="detail-gate" class="hidden"></div>

          <section id="detail-attachments-sec" class="section hidden">
            <div class="section-head">
              <h2 id="detail-attachments-title" class="section-title">Attachments</h2>
              <span id="detail-attachments-meta" class="section-meta"></span>
            </div>
            <div id="detail-attachments" class="artifact-strip"></div>
          </section>

          <section id="detail-tasks-sec" class="section hidden">
            <div class="section-head">
              <h2 id="detail-tasks-title" class="section-title">Tasks</h2>
              <span id="detail-tasks-meta" class="section-meta"></span>
            </div>
            <ol id="detail-tasks-list" class="task-chain"></ol>
          </section>

          <section class="section">
            <div class="seg-tabs" role="tablist">
              <div class="seg-group">
                <button type="button" id="detail-tab-transcript" class="seg-tab" data-subtab="transcript" role="tab" aria-selected="false">Transcript</button>
                <button type="button" id="detail-tab-thread" class="seg-tab active" data-subtab="thread" role="tab" aria-selected="true">Messages</button>
                <button type="button" id="detail-tab-events" class="seg-tab" data-subtab="events" role="tab" aria-selected="false">Events</button>
              </div>
              <span id="detail-seq" class="section-meta">seq #0</span>
            </div>
            <div id="detail-transcript" class="activity-list hidden"></div>
            <div id="detail-messages" class="activity-list"></div>
            <ol id="detail-events" class="event-list hidden"></ol>
          </section>
        </div>

        <!-- VIEW: Tasks -->
        <div id="view-tasks" class="ws-inner view hidden">
          <div class="goal-head">
            <h1 class="goal-title">Tasks</h1>
            <div id="task-summary" class="meta-strip">0 tasks</div>
          </div>
          <div id="tasks-approval-strip" class="stack hidden"></div>
          <div id="task-board" class="task-groups"></div>
        </div>

        <!-- VIEW: Scheduled -->
        <div id="view-scheduled" class="ws-inner view hidden">
          <div class="goal-head">
            <h1 class="goal-title">Scheduled messages</h1>
            <div id="scheduled-summary" class="meta-strip">0 pending</div>
          </div>
          <div id="scheduled-list" class="flat-list"></div>
        </div>

        <!-- VIEW: Feed & Messages -->
        <div id="view-messages" class="ws-inner view hidden">
          <form id="filter-form" class="filter-bar">
            <input id="filter-channel" class="field field-sm" type="search" placeholder="channel (e.g. auth)" autocomplete="off">
            <input id="filter-label" class="field field-sm" type="search" placeholder="label (k=v)" autocomplete="off">
            <input id="filter-search" class="field" type="search" placeholder="search messages…" autocomplete="off">
            <button type="button" id="filter-pinned" class="jv-pill" aria-pressed="false">Pinned</button>
            <button type="submit" class="btn-primary">Filter</button>
            <button type="button" id="filter-reset" class="btn-subtle">Reset</button>
          </form>
          <div class="messages-grid">
            <div id="message-list" class="activity-list"></div>
            <aside id="thread-drawer" class="thread-drawer hidden">
              <div class="section-head">
                <div class="thread-head-left">
                  <h2 id="thread-title" class="section-title">Thread</h2>
                  <span id="thread-proj-badge" class="meta-chip hidden"></span>
                </div>
                <div class="thread-head-actions">
                  <button type="button" id="thread-raw-toggle" class="jv-pill hidden" aria-pressed="false">Raw</button>
                  <button type="button" id="thread-close" class="text-action">Close</button>
                </div>
              </div>
              <div id="thread-facts" class="thread-facts hidden"></div>
              <div id="thread-messages" class="activity-list"></div>
            </aside>
          </div>
        </div>
      </div>

      <!-- Sticky Bottom Composer (only shown in --supervisor mode) -->
      <form id="steer-dock" class="steer-dock hidden">
        <div class="steer-inner">
          <select id="steer-target" class="mode-select target-select" aria-label="Target session or channel"></select>
          <select id="steer-kind" class="mode-select kind-select" aria-label="Message kind">
            <option value="ask">ask</option>
            <option value="steer">steer</option>
            <option value="note">note</option>
          </select>
          <input id="steer-input" class="field" type="text" placeholder="Message session or #channel…" autocomplete="off">
          <button type="submit" id="steer-submit" class="btn-primary">Send</button>
        </div>
      </form>
    </main>
  </div>

  <!-- Mobile Bottom Navigation -->
  <nav class="m-nav mobile-only" aria-label="Mobile tabs">
    <button type="button" class="m-tab tab-btn active" data-tab="inbox">
      <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-inbox"></use></svg>
      <span>Inbox</span>
    </button>
    <button type="button" class="m-tab tab-btn" data-tab="apps">
      <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-apps"></use></svg>
      <span>Sessions</span>
    </button>
    <button type="button" class="m-tab tab-btn" data-tab="tasks">
      <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-tasks"></use></svg>
      <span>Tasks</span>
    </button>
    <button type="button" class="m-tab tab-btn" data-tab="messages">
      <svg class="ico" viewBox="0 0 16 16" aria-hidden="true"><use href="#ico-feed"></use></svg>
      <span>Feed</span>
    </button>
  </nav>

  <script src="/app.js" defer></script>
</body>
</html>
`;

export const APP_CSS = `:root {
  --rail: #0d0f12;
  --canvas: #121418;
  --surface: #181b21;
  --hover: rgba(255, 255, 255, 0.04);
  --selected: rgba(255, 255, 255, 0.07);
  --line: rgba(255, 255, 255, 0.08);
  --line-soft: rgba(255, 255, 255, 0.045);
  --line-strong: rgba(255, 255, 255, 0.15);

  --ink: #eff1f5;
  --ink-2: #b4bcc9;
  --ink-3: #8c95a8;

  --accent: #6aa2ff;
  --accent-hover: #82b2ff;
  --accent-ink: #071222;

  --ok: #4bc46f;
  --warn: #e5aa3e;
  --warn-surface: rgba(229, 170, 62, 0.085);
  --warn-line: rgba(229, 170, 62, 0.28);
  --warn-ink: #f4ca76;

  --err: #e66d6d;
  --err-surface: rgba(230, 109, 109, 0.085);
  --err-line: rgba(230, 109, 109, 0.28);
  --err-ink: #f39a9a;

  --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", sans-serif;
  --mono: "SF Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --radius: 8px;
}

:root.light {
  --rail: #f3f4f7;
  --canvas: #ffffff;
  --surface: #f7f8fa;
  --hover: rgba(15, 23, 42, 0.045);
  --selected: rgba(15, 23, 42, 0.08);
  --line: rgba(15, 23, 42, 0.1);
  --line-soft: rgba(15, 23, 42, 0.06);
  --line-strong: rgba(15, 23, 42, 0.18);

  --ink: #11141a;
  --ink-2: #3d4554;
  --ink-3: #576071;

  --accent: #1d5fd6;
  --accent-hover: #174eb4;
  --accent-ink: #ffffff;

  --ok: #1a7f37;
  --warn: #9a6700;
  --warn-surface: rgba(180, 120, 0, 0.08);
  --warn-line: rgba(180, 120, 0, 0.32);
  --warn-ink: #7a4e00;

  --err: #c92a2a;
  --err-surface: rgba(201, 42, 42, 0.075);
  --err-line: rgba(201, 42, 42, 0.3);
  --err-ink: #a61e1e;
}

* { box-sizing: border-box; }
::selection { background: rgba(106, 162, 255, 0.28); color: var(--ink); }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--canvas);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 13.5px;
  line-height: 1.5;
  overflow-x: hidden;
  -webkit-font-smoothing: antialiased;
}
.mono { font-family: var(--mono); }
.tabular { font-variant-numeric: tabular-nums; }
.hidden { display: none !important; }
.mobile-only { display: none; }
.muted { color: var(--ink-3); font-size: 12.5px; }
.sep { color: var(--ink-3); }
button { font: inherit; color: inherit; cursor: pointer; }
button:focus-visible, input:focus-visible, select:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.ico { width: 15px; height: 15px; flex-shrink: 0; display: inline-block; }
.ico-ok { color: var(--ok); }
.ico-warn { color: var(--warn); }
.ico-accent { color: var(--accent); }
.ico-muted { color: var(--ink-3); }

.dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; display: inline-block; }
.dot-ok, .status-live { background: var(--ok); }
.dot-accent { background: var(--accent); }
.dot-warn, .status-connecting { background: var(--warn); }
.dot-err, .status-error { background: var(--err); }
.dot-idle { background: var(--ink-3); }

/* Auth Gate & Toast */
.auth-gate {
  position: fixed;
  inset: 0;
  background: rgba(10, 12, 16, 0.86);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  z-index: 60;
}
.auth-panel {
  width: 100%;
  max-width: 380px;
  background: var(--canvas);
  border: 1px solid var(--line-strong);
  border-radius: 12px;
  padding: 22px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.error-inline { color: var(--err-ink); font-size: 12.5px; }
.toast {
  position: fixed;
  top: 14px;
  right: 16px;
  z-index: 50;
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: var(--radius);
  padding: 9px 14px;
  font-size: 12.5px;
  color: var(--ink);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.32);
}
.toast-err { border-color: var(--err-line); color: var(--err-ink); }

/* Desktop Shell */
.app {
  display: grid;
  grid-template-columns: 296px minmax(0, 1fr);
  height: 100vh;
  overflow: hidden;
}

.rail {
  background: var(--rail);
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.rail-top {
  padding: 13px 16px 12px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.brand { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; letter-spacing: -0.015em; }
.ts-link { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--ink-2); font-family: var(--mono); }

.rail-nav { padding: 8px 10px; border-bottom: 1px solid var(--line); display: flex; flex-direction: column; gap: 2px; }
.nav-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--ink-2);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
}
.nav-item:hover { background: var(--hover); color: var(--ink); }
.nav-item.active { background: var(--selected); color: var(--ink); }
.nav-left { display: flex; align-items: center; gap: 9px; }
.count { font-family: var(--mono); font-size: 12px; color: var(--ink-3); font-variant-numeric: tabular-nums; }
.count-warn { color: var(--warn-ink); background: var(--warn-surface); padding: 1px 7px; border-radius: 999px; font-weight: 600; }

.rail-apps { flex: 1; overflow-y: auto; padding: 10px 10px 14px; display: flex; flex-direction: column; gap: 10px; }
.rail-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 9px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-3);
}
.rail-head-title { display: inline-flex; align-items: center; gap: 6px; }
.rail-group-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.mini-tab {
  border: none;
  background: transparent;
  color: var(--ink-3);
  font-size: 12px;
  font-weight: 500;
  padding: 2px 0;
  border-bottom: 1.5px solid transparent;
  border-radius: 0;
  line-height: 1.3;
}
.mini-tab:hover { color: var(--ink); }
.mini-tab.active { color: var(--ink); border-bottom-color: var(--ink); }
.rail-channels-head { margin-top: 8px; padding-top: 10px; border-top: 1px solid var(--line); }
.app-groups { display: flex; flex-direction: column; gap: 14px; }
.app-group { display: flex; flex-direction: column; gap: 3px; }
.app-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 9px 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}
.app-label-working { color: var(--accent); }
.app-label-waiting { color: var(--warn-ink); }
.app-label-idle { color: var(--ink-3); }
.app-sub { font-weight: 400; color: var(--ink-3); font-family: var(--mono); font-size: 12px; }
.agent-row {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 9px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  text-align: left;
}
.agent-row:hover { background: var(--hover); }
.agent-row.selected { background: var(--selected); border-color: var(--line); }
.agent-row.is-working { background: rgba(106, 162, 255, 0.06); border-color: rgba(106, 162, 255, 0.16); }
.agent-row.is-working:hover { background: rgba(106, 162, 255, 0.1); }
.agent-row.is-working.selected { background: rgba(106, 162, 255, 0.13); border-color: rgba(106, 162, 255, 0.3); }
.agent-row.is-waiting { background: var(--warn-bg); border-color: var(--warn-line); }
.agent-row-top { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.agent-row-top .dot { margin-top: 5px; }
.agent-name {
  flex: 1;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.35;
  color: var(--ink);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.agent-sub { padding-left: 15px; font-size: 12px; color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agent-right { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; margin-top: 2px; }
.agent-age { font-family: var(--mono); font-size: 12px; color: var(--ink-3); font-variant-numeric: tabular-nums; flex-shrink: 0; }
.working-dots { display: inline-flex; align-items: center; gap: 3px; padding: 2px 0; }
.working-dots span {
  width: 3.5px;
  height: 3.5px;
  border-radius: 50%;
  background: var(--accent);
  animation: pb-pulse 1.2s ease-in-out infinite;
}
.working-dots span:nth-child(2) { animation-delay: 0.2s; }
.working-dots span:nth-child(3) { animation-delay: 0.4s; }
@keyframes pb-pulse {
  0%, 80%, 100% { opacity: 0.28; transform: scale(0.85); }
  40% { opacity: 1; transform: scale(1.1); }
}
@media (prefers-reduced-motion: reduce) {
  .working-dots span { animation: none; opacity: 0.85; }
}
.agent-meta { padding-left: 15px; font-size: 12px; color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.st-warn { color: var(--warn-ink); }
.st-err { color: var(--err-ink); }
.st-work { color: var(--accent); font-weight: 500; }

.session-tree { display: flex; flex-direction: column; gap: 2px; }
.subagent-tree {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-left: 14px;
  padding-left: 8px;
  border-left: 1px solid var(--line);
}
.subagent-row {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  text-align: left;
}
.subagent-row:hover { background: var(--hover); }
.subagent-row.selected { background: var(--selected); border-color: var(--line); }
.subagent-row.is-working { background: rgba(106, 162, 255, 0.05); }
.subagent-name {
  flex: 1;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.3;
  color: var(--ink-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.subagent-meta { padding-left: 15px; font-size: 12px; color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stale-group { margin-top: 4px; }
.stale-summary {
  list-style: none;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 9px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-3);
  border-radius: 6px;
}
.stale-summary::-webkit-details-marker { display: none; }
.stale-summary:hover { background: var(--hover); color: var(--ink-2); }
.stale-list { display: flex; flex-direction: column; gap: 2px; margin-top: 2px; opacity: 0.72; }

.channel-list { display: flex; flex-direction: column; gap: 2px; }
.channel-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 9px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--ink-2);
  font-family: var(--mono);
  font-size: 12px;
  text-align: left;
}
.channel-btn:hover { background: var(--hover); color: var(--ink); }
.channel-btn.active { background: var(--selected); color: var(--accent); }

.rail-foot {
  padding: 10px 14px;
  border-top: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--ink-3);
}
.foot-meta { display: inline-flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Buttons & Controls */
.ghost-btn {
  background: transparent;
  border: 1px solid var(--line-strong);
  color: var(--ink-2);
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ghost-btn:hover { background: var(--hover); color: var(--ink); }
.btn-compact { padding: 4px 8px; font-size: 12px; }
.btn-primary {
  background: var(--accent);
  color: var(--accent-ink);
  border: 1px solid var(--accent);
  border-radius: 6px;
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
.btn-primary:hover { background: var(--accent-hover); }
.btn-subtle {
  background: transparent;
  color: var(--ink);
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  padding: 7px 12px;
  font-size: 13px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
.btn-subtle:hover { background: var(--hover); }
.btn-danger-quiet {
  background: transparent;
  color: var(--err-ink);
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 7px 10px;
  font-size: 13px;
  font-weight: 500;
}
.btn-danger-quiet:hover { background: var(--err-surface); border-color: var(--err-line); }
.btn-full { width: 100%; }
.btn-inline { padding: 4px 10px; font-size: 12px; }
.text-action, .btn-link {
  background: transparent;
  border: none;
  padding: 0;
  font-size: 12px;
  color: var(--ink-3);
}
.text-action:hover, .btn-link:hover { color: var(--ink); }

.field {
  flex: 1;
  min-width: 140px;
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  padding: 7px 11px;
  color: var(--ink);
  font: inherit;
  font-size: 13px;
}
.field::placeholder { color: var(--ink-3); }
.field-sm { flex: 0 1 170px; min-width: 120px; }
.mode-select {
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  padding: 7px 9px;
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 500;
}
.target-select { max-width: 190px; }
.kind-select { max-width: 90px; }

/* Workspace */
.workspace { display: flex; flex-direction: column; min-height: 0; background: var(--canvas); }
.ws-header {
  padding: 12px 28px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.ws-crumb { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--ink-2); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ws-crumb strong { color: var(--ink); font-weight: 600; }
.ws-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

.action-drawer {
  padding: 14px 28px;
  border-bottom: 1px solid var(--line);
  background: var(--rail);
}
.drawer-form { max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px; }
.drawer-head { display: flex; align-items: center; justify-content: space-between; font-size: 13px; }
.drawer-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }

.ws-scroll { flex: 1; overflow-y: auto; padding: 20px 28px 28px; }
.ws-inner { max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 22px; }

.goal-head { display: flex; flex-direction: column; gap: 6px; }
.goal-title { margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -0.022em; line-height: 1.25; color: var(--ink); overflow-wrap: anywhere; }
.meta-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 12.5px; color: var(--ink-2); }
.state-inline { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; }
.state-waiting_human { color: var(--warn-ink); }
.state-claimed, .state-working { color: var(--accent); }
.state-completed, .state-ready, .state-idle { color: var(--ok); }
.state-failed, .state-blocked { color: var(--err-ink); }

.stack { display: flex; flex-direction: column; gap: 10px; }
.empty-note { padding: 14px 2px; color: var(--ink-3); font-size: 13px; }

/* Attention / Approval / Ask / Stale boxes */
.nudge-box {
  background: var(--warn-surface);
  border: 1px solid var(--warn-line);
  border-radius: var(--radius);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.nudge-box.stale-box { background: var(--err-surface); border-color: var(--err-line); }
.nudge-top { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.nudge-heading { font-size: 14px; font-weight: 600; color: var(--warn-ink); }
.nudge-box.stale-box .nudge-heading { color: var(--err-ink); }
.nudge-meta { font-family: var(--mono); font-size: 12px; color: var(--warn-ink); }
.nudge-box.stale-box .nudge-meta { color: var(--err-ink); }
.nudge-copy { margin: 0; font-size: 13.5px; color: var(--ink); max-width: 70ch; white-space: pre-wrap; overflow-wrap: anywhere; }
.nudge-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

/* Sections & Lists */
.section { display: flex; flex-direction: column; gap: 8px; }
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 7px;
  border-bottom: 1px solid var(--line);
}
.section-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--ink); }
.section-title-warn { color: var(--warn-ink); }
.section-meta { font-family: var(--mono); font-size: 12px; color: var(--ink-2); font-variant-numeric: tabular-nums; }

.flat-list { display: flex; flex-direction: column; border-top: 1px solid var(--line-soft); }
.flat-row {
  width: 100%;
  background: transparent;
  border: none;
  border-bottom: 1px solid var(--line);
  padding: 11px 4px;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.flat-row-btn:hover { background: var(--hover); }
.flat-row-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.flat-row-title { font-size: 13.5px; font-weight: 600; color: var(--ink); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.flat-row-sub { font-size: 12px; color: var(--ink-3); padding-left: 15px; }
.flat-row-body { font-size: 12.5px; color: var(--ink-2); padding-left: 15px; overflow-wrap: anywhere; white-space: pre-wrap; }

/* Attachments */
.artifact-strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
.artifact-tile {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  text-decoration: none;
  color: inherit;
}
.artifact-tile:hover { border-color: var(--line-strong); }
.attach-preview { width: 100%; max-height: 150px; object-fit: cover; display: block; background: var(--rail); border-bottom: 1px solid var(--line); }
.artifact-foot { padding: 8px 11px; display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--ink-2); font-family: var(--mono); }
.attach-link { color: var(--accent); font-family: var(--mono); font-size: 12px; text-decoration: none; }
.attach-link:hover { text-decoration: underline; }

/* Fleet Pulse Strip (glanceable mobile + desktop overview) */
.pulse-strip {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
.pulse-tile {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 10px 12px;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  cursor: pointer;
}
.pulse-tile:hover { border-color: var(--line-strong); background: var(--hover); }
.pulse-label {
  font-size: 11px;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ink-3);
}
.pulse-val {
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.025em;
  line-height: 1.15;
  color: var(--ink);
  font-variant-numeric: tabular-nums;
}
.pulse-val.pulse-accent { color: var(--accent); }
.pulse-val.pulse-warn { color: var(--warn-ink); }
.pulse-sub {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.run-row-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.run-row-left .dot { flex-shrink: 0; }
.lease-timer { white-space: nowrap; flex-shrink: 0; }

/* Tasks */
/* Nodes capacity strip */
.nodes-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 10px;
}
.node-card {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 11px 13px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.node-card.is-draining {
  border-color: var(--warn-line);
  background: var(--warn-surface);
}
.node-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.node-ident {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.node-host {
  font-weight: 600;
  font-size: 13px;
  color: var(--ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.node-os {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--ink-3);
}
.node-top-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.node-slots {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--ink-2);
  font-variant-numeric: tabular-nums;
}
.node-badge-draining {
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  color: var(--warn-ink);
  background: var(--warn-surface);
  border: 1px solid var(--warn-line);
  border-radius: 999px;
  padding: 1px 7px;
}
.node-meter-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--ink-2);
  font-variant-numeric: tabular-nums;
}
.node-load-meter {
  flex: 1;
  min-width: 64px;
  height: 6px;
  appearance: none;
  -webkit-appearance: none;
  border: none;
  border-radius: 999px;
  overflow: hidden;
  background: var(--line);
}
.node-load-meter::-webkit-progress-bar {
  background: var(--line);
  border-radius: 999px;
}
.node-load-meter::-webkit-progress-value {
  background: var(--ok);
  border-radius: 999px;
}
.node-load-meter::-moz-progress-bar {
  background: var(--ok);
  border-radius: 999px;
}
.node-load-meter.load-warn::-webkit-progress-value { background: var(--warn); }
.node-load-meter.load-warn::-moz-progress-bar { background: var(--warn); }
.node-load-meter.load-high::-webkit-progress-value { background: var(--err); }
.node-load-meter.load-high::-moz-progress-bar { background: var(--err); }
.node-caps {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.node-cap-chip {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--ink-2);
  background: var(--hover);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 1px 6px;
}
.node-tasks {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--line-soft);
}
.node-task-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--ink-2);
  min-width: 0;
}
.node-task-label {
  font-family: var(--mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.node-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 4px;
  border-top: 1px solid var(--line-soft);
}

.task-groups { display: flex; flex-direction: column; gap: 22px; }
.task-chain { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.task-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 4px;
  border-bottom: 1px solid var(--line-soft);
  font-size: 13.5px;
}
.task-row:last-child { border-bottom: none; }
.task-main { display: flex; align-items: center; gap: 10px; min-width: 0; flex: 1; }
.task-id { font-family: var(--mono); font-size: 12px; color: var(--ink-3); flex-shrink: 0; }
.task-title-text { overflow-wrap: anywhere; }
.task-done { color: var(--ink-3); }
.task-active { color: var(--ink); font-weight: 500; }
.task-blocked { color: var(--ink-2); }
.task-right { display: inline-flex; align-items: center; gap: 10px; font-family: var(--mono); font-size: 12px; color: var(--ink-3); flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; }
.lease-timer { font-variant-numeric: tabular-nums; color: var(--ink-2); }

/* Sub-tabs & Feed / Events */
.seg-tabs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--line);
}
.seg-group { display: inline-flex; gap: 18px; }
.seg-tab {
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  padding: 0 2px 8px;
  margin-bottom: -9px;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-3);
}
.seg-tab.active { color: var(--ink); border-bottom-color: var(--accent); }

.filter-bar { display: flex; flex-wrap: wrap; gap: 8px; }
.messages-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
.messages-grid.with-thread { grid-template-columns: minmax(0, 1fr) 340px; }
.thread-drawer { border-left: 1px solid var(--line); padding-left: 16px; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.thread-head-left { display: inline-flex; align-items: baseline; gap: 8px; flex-wrap: wrap; min-width: 0; }
.thread-head-actions { display: inline-flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.thread-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding: 5px 0;
  border-top: 1px solid var(--line-soft);
  border-bottom: 1px solid var(--line-soft);
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--ink-3);
}
.thread-fact { display: inline-flex; align-items: baseline; gap: 4px; }
.thread-fact-label { color: var(--ink-3); }
.thread-fact-val { color: var(--ink-2); font-weight: 500; }
.thread-fact-ok .thread-fact-val { color: var(--ok); }
.thread-fact-warn .thread-fact-val { color: var(--warn-ink); }
.thread-sec { display: flex; flex-direction: column; gap: 2px; border-bottom: 1px solid var(--line-soft); padding-bottom: 4px; }
.thread-sec:last-child { border-bottom: none; }
.thread-sec-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  background: transparent;
  border: none;
  padding: 5px 2px;
  text-align: left;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--ink-2);
  cursor: pointer;
}
.thread-sec-head:hover { color: var(--ink); }
.brief-diff {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
  margin: 8px 0;
  padding: 8px 10px;
  border-left: 2px solid var(--warn-ink);
  background: var(--bg-soft);
  font-size: 12px;
}
.brief-diff-col { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.brief-diff-label { font-family: var(--mono); font-size: 11px; color: var(--ink-3); text-transform: uppercase; letter-spacing: 0.03em; }
.brief-diff-title { font-weight: 600; color: var(--ink); word-break: break-word; }
.brief-diff-body { color: var(--ink-2); white-space: pre-wrap; word-break: break-word; margin: 0; font-family: var(--mono); font-size: 11.5px; }
.act-warn-chip { color: var(--warn-ink); border-color: var(--warn-ink); font-weight: 500; }
.thread-sec-noise .thread-sec-head { color: var(--ink-3); }
.thread-sec-count { color: var(--ink-3); }
.thread-new-dot {
  margin-left: auto;
  font-family: var(--mono);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--accent);
}
.thread-sec-body { display: flex; flex-direction: column; }

.activity-list { display: flex; flex-direction: column; }
.act-row { padding: 10px 2px; border-bottom: 1px solid var(--line-soft); display: flex; flex-direction: column; gap: 4px; }
.act-row:last-child { border-bottom: none; }
.act-head { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; font-size: 12.5px; flex-wrap: wrap; }
.act-head-left { display: inline-flex; align-items: baseline; gap: 6px; flex-wrap: wrap; min-width: 0; }
.act-who { font-weight: 600; color: var(--ink); }
.act-role-user { font-weight: 600; color: var(--accent); }
.act-role-assistant { font-weight: 600; color: var(--ink); }
.transcript-banner { font-size: 12px; color: var(--ink-3); font-family: var(--mono); padding: 6px 2px 4px; }
.act-arrow { color: var(--ink-3); font-size: 12px; }
.act-dest { font-weight: 500; color: var(--ink-2); }
.act-kind { font-family: var(--mono); font-size: 12px; color: var(--ink-3); }
.act-kind-ask { color: var(--warn-ink); }
.act-kind-steer { color: var(--accent); }
.act-id { font-family: var(--mono); font-size: 12px; color: var(--ink-3); }
.act-time { font-family: var(--mono); font-size: 12px; color: var(--ink-3); }
.act-text { margin: 0; font-size: 13.5px; line-height: 1.5; color: var(--ink-2); white-space: pre-wrap; overflow-wrap: anywhere; max-width: 72ch; }
.act-text.clamped {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.expand-btn {
  align-self: flex-start;
  background: transparent;
  border: none;
  padding: 2px 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--accent);
}
.expand-btn:hover { text-decoration: underline; }
.act-foot { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 2px; font-size: 12px; color: var(--ink-3); }
.meta-chip { font-family: var(--mono); font-size: 12px; color: var(--ink-3); }

/* Quiet Structured-Payload Block Reader (Slice 3) */
.data-block {
  margin-top: 4px;
  border-top: 1px solid var(--line-soft);
  padding-top: 4px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.data-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.data-toggle {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  background: transparent;
  border: none;
  padding: 2px 0;
  text-align: left;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--ink-3);
  cursor: pointer;
}
.data-toggle:hover { color: var(--ink); }
.data-chev { flex: 0 0 auto; color: var(--ink-3); }
.data-tag { flex: 0 0 auto; font-weight: 600; color: var(--ink-2); }
.data-preview {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink-3);
}
.data-body {
  padding: 4px 0 2px 12px;
  border-left: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.data-mode-bar, .jv-mode-bar {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.jv-pill {
  background: transparent;
  border: 1px solid var(--line-soft);
  border-radius: 4px;
  padding: 1px 6px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--ink-3);
  cursor: pointer;
}
.jv-pill:hover { color: var(--ink); border-color: var(--line); }
.jv-pill.active { color: var(--ink); border-color: var(--accent); }
.jv-tree {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-family: var(--mono);
  font-size: 12px;
  line-height: 1.45;
  min-width: 0;
}
.jv-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 1px 4px;
  border-radius: 4px;
  min-width: 0;
}
.jv-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}
.jv-key { color: var(--ink-2); font-weight: 500; flex: 0 0 auto; }
.jv-val { color: var(--ink); overflow-wrap: anywhere; min-width: 0; }
.jv-val-str { color: var(--ink); white-space: pre-wrap; }
.jv-val-num { color: var(--accent); }
.jv-val-bool { color: var(--ok); }
.jv-val-null { color: var(--ink-3); font-style: italic; }
.jv-note { font-size: 11px; color: var(--warn-ink); }
.jv-branch-btn {
  background: transparent;
  border: none;
  padding: 0;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--ink-3);
  cursor: pointer;
  text-align: left;
}
.jv-branch-btn:hover { color: var(--ink); }
.jv-children {
  padding-left: 14px;
  border-left: 1px solid var(--line-soft);
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.jv-trunc-btn {
  flex: 0 0 auto;
  background: transparent;
  border: 1px solid var(--line-soft);
  border-radius: 3px;
  padding: 0 4px;
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.3;
  color: var(--ink-3);
  cursor: pointer;
}
.jv-trunc-btn:hover { color: var(--ink); border-color: var(--line); }
.jv-copy {
  flex: 0 0 auto;
  margin-left: auto;
  background: transparent;
  border: none;
  padding: 0 4px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--ink-3);
  cursor: pointer;
}
.jv-copy:hover { color: var(--accent); text-decoration: underline; }
@media (hover: hover) {
  .jv-row > .jv-line > .jv-copy { opacity: 0; transition: opacity 120ms ease; }
  .jv-row:hover:not(:has(.jv-row:hover)) > .jv-line > .jv-copy,
  .jv-row:focus-within:not(:has(.jv-row:focus-within)) > .jv-line > .jv-copy { opacity: 1; }
}
@media (hover: none) {
  .jv-row > .jv-line > .jv-copy { opacity: 0.85; }
}
.jv-more-btn {
  align-self: flex-start;
  background: transparent;
  border: none;
  padding: 2px 0;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--accent);
  cursor: pointer;
}
.jv-more-btn:hover { text-decoration: underline; }
.md-render {
  font-family: var(--sans);
  font-size: 13px;
  line-height: 1.5;
  color: var(--ink-2);
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 0;
  min-width: 0;
}
.md-p { margin: 0; overflow-wrap: anywhere; }
.md-h { font-weight: 600; color: var(--ink); margin-top: 2px; }
.md-h-1 { font-size: 15px; }
.md-h-2 { font-size: 14px; }
.md-h-3, .md-h-4 { font-size: 13px; }
.md-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 2px; }
.md-code {
  margin: 2px 0;
  padding: 6px 8px;
  background: var(--rail);
  border: 1px solid var(--line-soft);
  border-radius: 4px;
  font-family: var(--mono);
  font-size: 12px;
  overflow-x: auto;
  white-space: pre;
}
.md-inline {
  font-family: var(--mono);
  font-size: 12px;
  background: var(--rail);
  padding: 0 3px;
  border-radius: 3px;
}
.md-link { color: var(--accent); text-decoration: underline; overflow-wrap: anywhere; }
.handoff-summary, .offload-summary {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12.5px;
  color: var(--ink-2);
  min-width: 0;
}
.hs-meta { display: flex; flex-wrap: wrap; gap: 8px; font-family: var(--mono); font-size: 11.5px; color: var(--ink-3); }
.hs-list { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; }
.fact-retired { color: var(--ink-3); text-decoration: line-through; }
.hs-pre {
  margin: 2px 0 0;
  padding: 6px 8px;
  background: var(--rail);
  border: 1px solid var(--line-soft);
  border-radius: 4px;
  font-family: var(--mono);
  font-size: 11.5px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 220px;
  overflow-y: auto;
}

.event-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.event-row {
  display: grid;
  grid-template-columns: 54px 140px minmax(0, 1fr) 68px;
  align-items: baseline;
  gap: 10px;
  padding: 7px 4px;
  border-bottom: 1px solid var(--line-soft);
  font-size: 12.5px;
}

/* Option A: Human-readable triage cards & chronological chat viewer */
.section-head-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.error-box { border-color: rgba(232, 92, 92, 0.45); background: rgba(232, 92, 92, 0.06); }
.error-box .nudge-heading { color: var(--ink); }
.pill-err {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid rgba(232, 92, 92, 0.45);
  background: rgba(232, 92, 92, 0.14);
  color: var(--err);
  font-size: 11px;
  font-weight: 600;
  font-family: var(--mono);
}
.preview-quote {
  margin-top: 5px;
  font-size: 12.5px;
  line-height: 1.42;
  color: var(--ink-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.preview-quote-err { color: var(--err); }
.tool-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 6px;
}
.tool-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 2px 7px;
  border-radius: 5px;
  border: 1px solid var(--line);
  background: var(--rail);
  color: var(--ink-2);
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
button.tool-pill { cursor: pointer; }
button.tool-pill:hover { border-color: var(--ink-3); color: var(--ink); }
.tool-pill-ok { border-color: rgba(75, 196, 111, 0.35); color: var(--ok); }
.tool-pill-err { border-color: rgba(232, 92, 92, 0.45); color: var(--err); }
.tool-detail-box {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: 5px;
  border: 1px solid var(--line-soft);
  background: var(--rail);
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--ink-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.human-msg-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin: 4px 0 2px;
}
.human-msg-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--line);
  background: var(--rail);
  color: var(--ink-2);
  font-family: var(--mono);
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
.human-msg-title { font-size: 13.5px; font-weight: 600; color: var(--ink); overflow-wrap: anywhere; }
.human-msg-summary { margin: 2px 0 0; font-size: 12.5px; line-height: 1.45; color: var(--ink-2); overflow-wrap: anywhere; }
.flat-row-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
}

/* Chronological Chat Log Viewer */
.transcript-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 8px;
  border: 1px solid var(--line-soft);
  border-radius: 7px;
  background: var(--rail);
  margin-bottom: 10px;
}
.transcript-toolbar-left { font-size: 11.5px; font-family: var(--mono); color: var(--ink-3); }
.transcript-toolbar-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.chat-stream {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 0 8px;
}
.chat-row {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.chat-row-user { align-items: flex-end; }
.chat-row-assistant { align-items: flex-start; }
.chat-bubble {
  max-width: 90%;
  min-width: 0;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface);
  overflow-wrap: anywhere;
}
.chat-user {
  max-width: 84%;
  background: var(--rail);
  border-color: var(--line);
}
.chat-assistant {
  max-width: 94%;
  background: var(--surface);
  border-color: var(--line-soft);
}
.chat-error {
  border-color: rgba(232, 92, 92, 0.48);
  background: rgba(232, 92, 92, 0.06);
}
.chat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 4px;
  font-size: 11.5px;
}
.chat-body {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.chat-body.clamped {
  display: -webkit-box;
  -webkit-line-clamp: 9;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.event-row:last-child { border-bottom: none; }
.ev-seq { font-family: var(--mono); color: var(--ink-3); font-variant-numeric: tabular-nums; }
.ev-type { font-family: var(--mono); color: var(--ink-2); }
.ev-type-accent { color: var(--accent); }
.ev-type-warn { color: var(--warn-ink); }
.ev-type-ok { color: var(--ok); }
.ev-desc { color: var(--ink); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ev-ts { font-family: var(--mono); color: var(--ink-3); text-align: right; font-variant-numeric: tabular-nums; }

/* Sticky Bottom Steer Bar */
.steer-dock { padding: 11px 28px; border-top: 1px solid var(--line); background: var(--rail); }
.steer-inner { max-width: 820px; margin: 0 auto; display: flex; align-items: center; gap: 8px; }

/* Mobile Responsive (<= 760px) */
.m-header { display: none; }
.m-nav { display: none; }

@media (max-width: 1040px) {
  .messages-grid.with-thread { grid-template-columns: minmax(0, 1fr); }
  .thread-drawer { border-left: none; border-top: 1px solid var(--line); padding-left: 0; padding-top: 12px; }
}

@media (max-width: 760px) {
  .mobile-only { display: flex; }
  .app { grid-template-columns: minmax(0, 1fr); height: auto; min-height: 100vh; overflow: visible; }
  .rail, .ws-header { display: none; }
  .workspace { min-height: 100vh; padding-bottom: 124px; }
  .ws-scroll { padding: 14px 14px 20px; overflow: visible; }
  .action-drawer { padding: 12px 14px; }
  .m-header {
    position: sticky;
    top: 0;
    z-index: 25;
    background: var(--canvas);
    border-bottom: 1px solid var(--line);
    padding: 12px 14px;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .m-title { font-size: 16px; font-weight: 600; letter-spacing: -0.02em; }
  .m-header-right { display: flex; align-items: center; gap: 8px; }
  .m-back {
    background: transparent;
    border: none;
    padding: 0;
    color: var(--accent);
    font-size: 14px;
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .steer-dock {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 58px;
    padding: 8px 10px;
    z-index: 30;
  }
  .steer-inner { gap: 6px; }
  .target-select { max-width: 92px; padding: 7px 6px; font-size: 12px; }
  .kind-select { max-width: 58px; padding: 7px 4px; font-size: 12px; }
  .steer-dock .field { min-width: 0; padding: 7px 9px; }
  .nudge-controls .field { flex: 1 1 100%; }
  .m-nav {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    height: 58px;
    background: var(--rail);
    border-top: 1px solid var(--line);
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    z-index: 31;
  }
  .m-tab {
    background: transparent;
    border: none;
    color: var(--ink-3);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    font-size: 12px;
    font-weight: 500;
  }
  .m-tab.active { color: var(--ink); }
  .event-row { grid-template-columns: 48px 110px minmax(0, 1fr); }
  .ev-ts { display: none; }
  .task-row { flex-direction: column; align-items: flex-start; gap: 6px; }
  .task-right { padding-left: 25px; justify-content: flex-start; }
  .pulse-strip { gap: 8px; }
  .pulse-tile { padding: 9px 10px; }
  .pulse-val { font-size: 18px; }
  .pulse-sub { font-size: 10.5px; }
  .chat-user { max-width: 92%; }
  .chat-assistant { max-width: 98%; }
  .chat-bubble { padding: 8px 10px; }
}
`;

export const APP_JS = String.raw`(() => {
  const STALE_SECONDS = 90;
  const STALE_WORKING_SECONDS = 120;
  const GHOST_SESSION_SECONDS = 300;
  const state = {
    view: "inbox",
    selectedSessionId: null,
    detailSubtab: "thread",
    detailUserPickedTab: false,
    transcriptBySession: new Map(),
    transcriptLimits: new Map(),
    transcriptReqSeqBySession: new Map(),
    transcriptLoadingId: null,
    transcriptsEnabled: false,
    transcriptShowTools: true,
    expandedToolKeys: new Set(),
    showIdleApps: false,
    rawMsgIds: new Set(),
    rosterGroupBy: "status",
    channel: "",
    label: "",
    search: "",
    pinnedOnly: false,
    openThreadId: null,
    supervisor: false,
    actor: null,
    authRequired: false,
    snapshot: null,
    nameById: new Map(),
    expandedMsgIds: new Set(),
    expandedDataIds: new Map(),
    dataViewModes: new Map(),
    threadRawMode: new Map(),
    threadSectionState: new Map(),
    threadSeenMaxId: new Map(),
    threadLastData: null,
    lastCopiedText: null,
    sse: null,
    toastTimer: null,
  };

  const el = (id) => document.getElementById(id);
  const mk = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  function mkIcon(symbolId, extraCls) {
    const defs = el("svg-defs");
    if (defs && defs.namespaceURI && typeof document.createElementNS === "function") {
      const svg = document.createElementNS(defs.namespaceURI, "svg");
      svg.setAttribute("class", extraCls ? "ico " + extraCls : "ico");
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("aria-hidden", "true");
      const use = document.createElementNS(defs.namespaceURI, "use");
      use.setAttribute("href", "#" + symbolId);
      svg.appendChild(use);
      return svg;
    }
    return mk("span", extraCls ? "dot " + extraCls : "dot");
  }

  function showToast(msg, isError) {
    const box = el("toast");
    if (!box) return;
    box.textContent = String(msg);
    box.className = isError ? "toast toast-err" : "toast";
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      box.classList.add("hidden");
    }, 3200);
  }

  function applyTheme(mode) {
    document.documentElement.classList.toggle("light", mode === "light");
    try { localStorage.setItem("peer-bus-theme", mode); } catch {}
  }
  try {
    const saved = localStorage.getItem("peer-bus-theme");
    if (saved === "light") applyTheme("light");
    const savedGroup = localStorage.getItem("peer-bus-roster-group");
    if (savedGroup === "app" || savedGroup === "status") state.rosterGroupBy = savedGroup;
  } catch {}
  function syncRosterGroupButtons() {
    if (el("group-by-status")) el("group-by-status").classList.toggle("active", state.rosterGroupBy === "status");
    if (el("group-by-app")) el("group-by-app").classList.toggle("active", state.rosterGroupBy === "app");
  }
  function setRosterGroupBy(mode) {
    state.rosterGroupBy = mode === "app" ? "app" : "status";
    try { localStorage.setItem("peer-bus-roster-group", state.rosterGroupBy); } catch {}
    syncRosterGroupButtons();
    if (state.snapshot) {
      renderRosterInto(el("roster-list"), state.snapshot);
      if (el("mobile-roster-list")) renderRosterInto(el("mobile-roster-list"), state.snapshot);
    }
  }
  syncRosterGroupButtons();
  if (el("group-by-status")) el("group-by-status").addEventListener("click", () => setRosterGroupBy("status"));
  if (el("group-by-app")) el("group-by-app").addEventListener("click", () => setRosterGroupBy("app"));
  const toggleTheme = () => {
    const isLight = document.documentElement.classList.contains("light");
    applyTheme(isLight ? "dark" : "light");
  };
  if (el("theme-toggle")) el("theme-toggle").addEventListener("click", toggleTheme);
  if (el("m-theme-toggle")) el("m-theme-toggle").addEventListener("click", toggleTheme);

  function deriveAppName(session) {
    if (session && typeof session.cwd === "string" && session.cwd.trim()) {
      const parts = session.cwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return last;
    }
    const name = String(session && session.name ? session.name : "");
    const at = name.indexOf("@");
    if (at > 0) return name.slice(0, at);
    return session && session.host ? String(session.host) : "sessions";
  }

  function shortSessionName(name) {
    const str = String(name || "");
    const hash = str.lastIndexOf("#");
    const at = str.indexOf("@");
    if (at > 0 && hash > at) return str.slice(0, at) + str.slice(hash);
    return str;
  }

  function shortModelName(model) {
    if (!model) return "";
    const raw = String(model).trim();
    const slash = raw.lastIndexOf("/");
    const base = slash >= 0 ? raw.slice(slash + 1) : raw;
    return base.replace(/-\d{4}(-TP\d+)?$/i, "");
  }

  const BOILERPLATE_ACTIVITY_RE =
    /^(?:complete assignment thoroughly:?|\[wait interrupted[^\]]*\]|\.{1,3}|try again|tatus|status|ok|yes|no|continue|#+\s*(?:target|task|assignment)\s*:?)$/i;

  const ERROR_SESSION_RE =
    /^(?:[✘✗✖]\s*|(?:error|fatal):\s*|retry failed\b|couldn't connect\b|connection refused\b|command failed\b|rate limit exceeded\b)|(?:econnrefused|etimedout|enotfound|http\s+(?:429|502|503)\b|status\s+(?:429|502|503)\b|retry failed after\s+\d+\s+attempts?)/i;

  function cleanTextLine(raw) {
    if (!raw) return "";
    const line = String(raw).split("\n").map((s) => s.trim()).find((s) => s.length > 0 && !BOILERPLATE_ACTIVITY_RE.test(s)) || "";
    return line.length > 110 ? line.slice(0, 109) + "…" : line;
  }

  function humanizeSessionLabel(raw) {
    if (!raw) return "";
    let s = String(raw).trim();
    if (!s) return "";
    // Strip redundant leading [repo@branch] bracket prefix if followed by real text
    const bracketed = /^\[[^\]\n]{2,64}\]\s+(.+)$/.exec(s);
    if (bracketed && bracketed[1] && bracketed[1].trim()) {
      s = bracketed[1].trim();
    }
    // Condense raw pasted URL labels cleanly
    if (isSafeHttpUrl(s) && !/\s/.test(s)) {
      try {
        const u = new URL(s);
        const pathPart = u.pathname && u.pathname !== "/" ? u.pathname : "";
        const compact = u.host.replace(/^www\./i, "") + pathPart;
        return compact.length > 56 ? compact.slice(0, 55) + "…" : compact;
      } catch {
        // fall through
      }
    }
    return s;
  }

  function detectSessionError(session, preview) {
    if (!session) return { isError: false, title: "", detail: "" };
    const age = Number(session.age_seconds ?? 0);
    if (age > GHOST_SESSION_SECONDS) return { isError: false, title: "", detail: "" };
    const rawLabel = session.label ? String(session.label).trim() : "";
    const rawAct = session.activity ? String(session.activity).trim() : "";
    let src = "";
    if (rawLabel && ERROR_SESSION_RE.test(rawLabel)) src = rawLabel;
    else if (rawAct && ERROR_SESSION_RE.test(rawAct)) src = rawAct;
    else if (preview && preview.is_error && preview.last_text) src = String(preview.last_text).trim();
    if (!src) return { isError: false, title: "", detail: "" };

    const stripped = src.replace(/^[✘✗✖⚠\s]+/, "").trim();
    const firstLine = stripped.split("\n").map((l) => l.trim()).find(Boolean) || stripped;
    let shortTitle = "session error";
    const retryMatch = /retry failed(?:\s+after\s+(\d+)\s+attempts?)?[:\s-]*(.*)$/i.exec(firstLine);
    if (retryMatch) {
      shortTitle = "retry loop failed";
    } else if (/couldn't connect|connection refused|econnrefused/i.test(firstLine)) {
      shortTitle = "connection refused";
    } else if (/etimedout|timed out/i.test(firstLine)) {
      shortTitle = "request timed out";
    } else if (/rate limit|http\s+429\b|status\s+429\b/i.test(firstLine)) {
      shortTitle = "rate limited (429)";
    } else if (/http\s+(?:502|503)\b|status\s+(?:502|503)\b/i.test(firstLine)) {
      shortTitle = "upstream unavailable";
    } else if (/command failed/i.test(firstLine)) {
      shortTitle = "command failed";
    } else if (/^fatal:/i.test(firstLine)) {
      shortTitle = "crashed";
    }
    const detail = firstLine.length > 160 ? firstLine.slice(0, 159) + "…" : firstLine;
    return { isError: true, title: shortTitle, detail };
  }

  function parseHumanMessage(m) {
    if (!m) return null;
    const rawText = String(m.text || "").trim();
    const meta = m.meta && typeof m.meta === "object" ? m.meta : null;
    const rawData =
      (meta && meta.data && typeof meta.data === "object" ? meta.data : null) ||
      (meta && meta.offload_result && typeof meta.offload_result === "object" ? meta.offload_result : null) ||
      (m.data && typeof m.data === "object" ? m.data : null);
    const data =
      rawData && rawData.offload_result && typeof rawData.offload_result === "object"
        ? rawData.offload_result
        : rawData && rawData.offload && typeof rawData.offload === "object"
          ? rawData.offload
          : rawData && rawData.handoff && typeof rawData.handoff === "object"
            ? rawData.handoff
            : rawData;

    // 1. Structured offload-result/v1
    if (data && data.schema === "offload-result/v1") {
      const code = typeof data.exit_code === "number" ? data.exit_code : null;
      const host = typeof data.host === "string" ? data.host : "";
      const dur = typeof data.duration_ms === "number" ? (data.duration_ms / 1000).toFixed(1) + "s" : "";
      const badge = code === 0 ? "offload ok" : "offload failed";
      const bits = [code !== null ? "exit " + code : null, dur || null, host ? "on " + host : null].filter(Boolean);
      const title = bits.length > 0 ? bits.join(" · ") : "Offload finished";
      const summary = cleanTextLine(rawText || (typeof data.summary === "string" ? data.summary : ""));
      return { badge, title, summary };
    }

    // 2. Structured offload/v1
    if (data && data.schema === "offload/v1") {
      const mode = typeof data.mode === "string" ? data.mode : "compute";
      const cmd = Array.isArray(data.cmd) ? data.cmd.join(" ") : (typeof data.prompt === "string" ? data.prompt : "");
      const title = cmd ? cleanTextLine(cmd) : "Offload request";
      const repo = typeof data.repo === "string" ? data.repo : "";
      return { badge: "offload · " + mode, title, summary: repo ? "repo " + repo : "" };
    }

    // 3. Structured handoff/v1
    if (data && data.schema === "handoff/v1") {
      const st = typeof data.status === "string" ? data.status : "update";
      const taskTitle = data.task && typeof data.task === "object" && typeof data.task.title === "string" ? data.task.title : "";
      const sum = typeof data.summary === "string" ? data.summary : (taskTitle || cleanTextLine(rawText));
      const br = typeof data.branch === "string" ? "branch " + data.branch : "";
      return { badge: "handoff · " + st, title: cleanTextLine(sum || "Session handoff"), summary: br };
    }

    if (!rawText) return null;

    // 4. Uppercase device/resource CLAIM or RELEASE wire pattern (avoids false hits on "Release notes...")
    const claimHead = /^(CLAIM|RELEASE)\s+(.+)$/.exec(rawText.split("\n")[0].trim());
    if (claimHead) {
      const verb = claimHead[1];
      const lineRest = claimHead[2].trim();
      const extraLines = rawText.split("\n").slice(1).join(" ").trim();
      // Split target before optional "(meta)" or spaced dash separator " — " / " - "
      const sepMatch = /^([^\n(]+?)(?:\s*\(([^)]+)\))?(?:\s+[—–-]\s+([\s\S]*)|:\s+([\s\S]*))?$/.exec(lineRest);
      const target = sepMatch && sepMatch[1] ? sepMatch[1].trim() : lineRest.slice(0, 64);
      if (target.length >= 2 && target.length <= 64) {
        const tail = ((sepMatch && (sepMatch[3] || sepMatch[4])) || extraLines || "").trim();
        const firstSentence = tail.split("\n").map((l) => l.trim()).find(Boolean) || "";
        const summary = firstSentence.length > 140 ? firstSentence.slice(0, 139) + "…" : firstSentence;
        return {
          badge: verb === "CLAIM" ? "claimed" : "released",
          title: (verb === "CLAIM" ? "Claimed " : "Released ") + target,
          summary,
        };
      }
    }

    // 5. Plain-text "offload: <cmd>" wire line
    const offMatch = /^offload:\s*(.+)$/is.exec(rawText);
    if (offMatch && offMatch[1]) {
      const rest = offMatch[1].trim();
      const firstLine = rest.split("\n")[0].trim();
      return {
        badge: "offload",
        title: firstLine.length > 90 ? firstLine.slice(0, 89) + "…" : firstLine,
        summary: rest.includes("\n") ? cleanTextLine(rest.split("\n").slice(1).join(" ")) : "",
      };
    }

    return null;
  }

  function resolveSessionHeadline(session, latestMsgBySession) {
    const preview = state.snapshot && state.snapshot.transcript_previews
      ? state.snapshot.transcript_previews[session.id]
      : null;
    const errInfo = detectSessionError(session, preview);
    if (errInfo.isError) {
      return deriveAppName(session) + " · " + errInfo.title;
    }
    if (session.label && String(session.label).trim()) {
      return humanizeSessionLabel(session.label);
    }
    const act = session.activity ? String(session.activity).trim() : "";
    if (act && !BOILERPLATE_ACTIVITY_RE.test(act)) return humanizeSessionLabel(act);
    if (preview && preview.last_text) {
      const snip = cleanTextLine(preview.last_text);
      if (snip) return snip;
    }
    const msg = latestMsgBySession && latestMsgBySession.get(session.id);
    if (msg) {
      const snippet = cleanTextLine(msg.text);
      if (snippet) return snippet;
    }
    return shortSessionName(session.name);
  }

  function buildLatestMsgMap(messages) {
    const map = new Map();
    for (const m of messages || []) {
      if (m.from_id && !map.has(m.from_id)) map.set(m.from_id, m);
    }
    return map;
  }

  function mkWorkingDots() {
    const wrap = mk("span", "working-dots");
    wrap.setAttribute("aria-label", "Working");
    wrap.appendChild(mk("span", ""));
    wrap.appendChild(mk("span", ""));
    wrap.appendChild(mk("span", ""));
    return wrap;
  }

  function buildTaskOwnerMap(tasks) {
    const taskByOwner = new Map();
    for (const t of tasks || []) {
      const eff = t.effective_state || t.status;
      if ((eff === "waiting_human" || eff === "claimed") && t.claimed_by_id && !taskByOwner.has(t.claimed_by_id)) {
        taskByOwner.set(t.claimed_by_id, t);
      }
    }
    return taskByOwner;
  }

  function sessionBucket(session, taskByOwner) {
    const heldTask = taskByOwner.get(session.id);
    const effTask = heldTask ? (heldTask.effective_state || heldTask.status) : null;
    const age = Number(session.age_seconds ?? 0);
    const isStaleTask = effTask === "claimed" && age > STALE_SECONDS;
    if (effTask === "waiting_human" || isStaleTask) {
      return { bucket: "waiting", heldTask, effTask, isStale: isStaleTask, isGhost: false };
    }
    if (!heldTask && age > GHOST_SESSION_SECONDS) {
      return { bucket: "stale", heldTask: null, effTask: null, isStale: true, isGhost: true };
    }
    if ((session.status === "working" || effTask === "claimed") && age <= STALE_WORKING_SECONDS) {
      return { bucket: "working", heldTask, effTask, isStale: false, isGhost: false };
    }
    return { bucket: "idle", heldTask, effTask, isStale: false, isGhost: false };
  }

  function parseStartedAtMs(session) {
    const t = session && session.started_at ? Date.parse(session.started_at) : NaN;
    return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
  }

  function buildSessionTrees(sessions, taskByOwner) {
    const bucketRank = { waiting: 0, working: 1, idle: 2, stale: 3 };
    const live = [];
    const staleGhosts = [];
    for (const s of sessions || []) {
      const info = sessionBucket(s, taskByOwner);
      if (info.isGhost) staleGhosts.push({ s, info });
      else live.push({ s, info });
    }
    staleGhosts.sort((a, b) => (a.s.age_seconds ?? 0) - (b.s.age_seconds ?? 0));

    // Group live sessions sharing the same (host, pid) into parent + nested subagents.
    // Never group sessions with missing/zero pid (e.g. external harnesses without a shared process).
    const byPidKey = new Map();
    const standalone = [];
    for (const item of live) {
      const pid = item.s.pid;
      const host = item.s.host;
      if (typeof pid === "number" && pid > 0 && host) {
        const key = host + ":" + pid;
        if (!byPidKey.has(key)) byPidKey.set(key, []);
        byPidKey.get(key).push(item);
      } else {
        standalone.push(item);
      }
    }

    const trees = [];
    const makeTree = (parentItem, childItems) => {
      const all = [parentItem, ...childItems];
      let bestBucket = parentItem.info.bucket;
      for (const it of childItems) {
        if (bucketRank[it.info.bucket] < bucketRank[bestBucket]) bestBucket = it.info.bucket;
      }
      const workingChildren = childItems.filter((c) => c.info.bucket === "working").length;
      const minAge = Math.min(...all.map((it) => Number(it.s.age_seconds ?? 0)));
      return {
        parent: parentItem,
        children: childItems,
        groupBucket: bestBucket,
        workingChildren,
        minAge,
      };
    };

    for (const group of byPidKey.values()) {
      if (group.length === 1) {
        trees.push(makeTree(group[0], []));
      } else {
        const ordered = [...group].sort((a, b) => {
          const ta = parseStartedAtMs(a.s);
          const tb = parseStartedAtMs(b.s);
          if (ta !== tb) return ta - tb;
          const la = a.s.label ? 0 : 1;
          const lb = b.s.label ? 0 : 1;
          if (la !== lb) return la - lb;
          return String(a.s.id).localeCompare(String(b.s.id));
        });
        const parentItem = ordered[0];
        const childItems = ordered
          .slice(1)
          .sort((a, b) => bucketRank[a.info.bucket] - bucketRank[b.info.bucket] || (a.s.age_seconds ?? 0) - (b.s.age_seconds ?? 0));
        trees.push(makeTree(parentItem, childItems));
      }
    }
    for (const item of standalone) {
      trees.push(makeTree(item, []));
    }

    return { trees, staleGhosts, liveCount: live.length };
  }

  function formatAge(sec) {
    const n = Math.max(0, Math.floor(Number(sec) || 0));
    if (n < 60) return n + "s";
    const m = Math.floor(n / 60);
    if (m < 60) return m + "m";
    return Math.floor(m / 60) + "h";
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

  function formatRelativeTime(iso) {
    if (!iso) return "";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return String(iso);
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 45) return "just now";
    if (diffSec < 3600) return Math.floor(diffSec / 60) + "m ago";
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + "h ago";
    return Math.floor(diffSec / 86400) + "d ago";
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function buildNameMap(data) {
    const map = new Map();
    if (state.actor && state.actor.id) map.set(state.actor.id, "you");
    for (const s of (data && data.sessions) || []) {
      if (s.id && s.name) map.set(s.id, shortSessionName(s.name));
    }
    for (const m of (data && data.messages) || []) {
      if (m.from_id && m.from_name && !map.has(m.from_id)) {
        map.set(m.from_id, shortSessionName(m.from_name));
      }
    }
    return map;
  }

  function resolvePeerName(rawId) {
    if (!rawId) return "all";
    const id = String(rawId);
    if (state.nameById && state.nameById.has(id)) return state.nameById.get(id);
    if (UUID_RE.test(id)) return id.slice(0, 8) + "…";
    return shortSessionName(id);
  }

  function shortenCwd(cwd) {
    if (!cwd) return "";
    return String(cwd).replace(/^\/(?:Users|home)\/[^/]+/, "~");
  }

  function formatTimeOnly(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().slice(11, 19);
  }

  function setView(nextView, sessionId, opts) {
    const prevSession = state.selectedSessionId;
    state.view = nextView;
    if (sessionId !== undefined) state.selectedSessionId = sessionId;
    if (nextView === "detail" && opts && opts.subtab) {
      state.detailUserPickedTab = true;
      state.detailSubtab = opts.subtab;
    } else if (nextView === "detail" && state.selectedSessionId !== prevSession) {
      state.detailUserPickedTab = false;
      state.detailSubtab = "thread";
    }
    for (const name of ["inbox", "apps", "detail", "tasks", "scheduled", "messages"]) {
      const node = el("view-" + name);
      if (node) node.classList.toggle("hidden", name !== nextView);
    }
    for (const btn of document.querySelectorAll(".nav-item")) {
      btn.classList.toggle("active", btn.dataset.view === nextView);
    }
    for (const btn of document.querySelectorAll(".tab-btn")) {
      const match = btn.dataset.tab === nextView || (nextView === "detail" && btn.dataset.tab === "apps");
      btn.classList.toggle("active", match);
    }
    const backBtn = el("m-back-btn");
    const mTitle = el("m-header-title");
    if (backBtn && mTitle) {
      if (nextView === "detail") {
        backBtn.classList.remove("hidden");
        const sess = findSelectedSession();
        mTitle.textContent = sess ? deriveAppName(sess) : "Session";
      } else {
        backBtn.classList.add("hidden");
        const titles = { inbox: "Inbox", apps: "Sessions", tasks: "Tasks", scheduled: "Scheduled", messages: "Feed" };
        mTitle.textContent = titles[nextView] || "peer-bus";
      }
    }
    if (state.snapshot) {
      updateCrumb(state.snapshot);
      if (nextView === "detail") {
        renderDetail(state.snapshot);
        if (state.selectedSessionId && state.transcriptsEnabled) void loadTranscript(state.selectedSessionId);
      }
      syncComposerTarget();
      if (nextView === "detail" && opts && opts.focusSteer && el("steer-input")) {
        try { el("steer-input").focus(); } catch {}
      }
    }
  }

  function openSessionChat(sessionId) {
    setView("detail", sessionId, { subtab: "transcript" });
  }

  function openSessionSteer(sessionId) {
    setView("detail", sessionId, { focusSteer: true });
  }

  for (const btn of document.querySelectorAll(".nav-item")) {
    btn.addEventListener("click", () => setView(btn.dataset.view, null));
  }
  for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.addEventListener("click", () => setView(btn.dataset.tab, null));
  }
  if (el("m-back-btn")) {
    el("m-back-btn").addEventListener("click", () => setView("inbox", null));
  }

  function findSelectedSession() {
    if (!state.snapshot || !state.selectedSessionId) return null;
    return (state.snapshot.sessions || []).find((s) => s.id === state.selectedSessionId) || null;
  }

  async function apiPost(path, payload) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    if (res.status === 401) {
      showAuthGate();
      throw new Error("Authentication required");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || ("HTTP " + res.status));
    }
    return data;
  }

  function showAuthGate(errText) {
    const gate = el("auth-gate");
    if (gate) gate.classList.remove("hidden");
    const err = el("auth-error");
    if (err) {
      if (errText) {
        err.textContent = errText;
        err.classList.remove("hidden");
      } else {
        err.classList.add("hidden");
      }
    }
  }

  if (el("auth-form")) {
    el("auth-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const input = el("auth-token-input");
      const token = input ? input.value.trim() : "";
      if (!token) return;
      try {
        await apiPost("/api/auth", { token });
        state.authRequired = false;
        if (input) input.value = "";
        el("auth-gate").classList.add("hidden");
        await loadSnapshot();
        connectSse();
      } catch (e) {
        showAuthGate(e instanceof Error ? e.message : String(e));
      }
    });
  }

  function openActionDrawer(mode) {
    const drawer = el("action-drawer");
    const taskForm = el("new-task-form");
    const schedForm = el("new-schedule-form");
    if (!drawer || !taskForm || !schedForm) return;
    const openingTask = mode === "task";
    const alreadyOpen = !drawer.classList.contains("hidden") && !(openingTask ? taskForm : schedForm).classList.contains("hidden");
    if (alreadyOpen) {
      drawer.classList.add("hidden");
      return;
    }
    drawer.classList.remove("hidden");
    taskForm.classList.toggle("hidden", !openingTask);
    schedForm.classList.toggle("hidden", openingTask);
  }

  if (el("open-task-btn")) el("open-task-btn").addEventListener("click", () => openActionDrawer("task"));
  if (el("open-schedule-btn")) el("open-schedule-btn").addEventListener("click", () => openActionDrawer("schedule"));
  for (const btn of document.querySelectorAll(".drawer-close")) {
    btn.addEventListener("click", () => el("action-drawer").classList.add("hidden"));
  }

  if (el("new-task-form")) {
    el("new-task-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const title = el("new-task-title").value.trim();
      if (!title) return;
      const channel = el("new-task-channel").value.trim() || undefined;
      const body = el("new-task-body").value.trim() || undefined;
      const needsRaw = el("new-task-needs").value.trim();
      const needs = needsRaw
        ? needsRaw.split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0)
        : undefined;
      try {
        await apiPost("/api/tasks", { title, body, channel, needs });
        el("new-task-title").value = "";
        el("new-task-body").value = "";
        el("new-task-needs").value = "";
        el("action-drawer").classList.add("hidden");
        showToast("Task created");
        await loadSnapshot();
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e), true);
      }
    });
  }

  if (el("new-schedule-form")) {
    el("new-schedule-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const to = el("sched-target").value.trim();
      const kind = el("sched-kind").value.trim() || "ask";
      const deliverInSeconds = Number(el("sched-delay").value);
      const text = el("sched-text").value.trim();
      if (!to || !text) return;
      try {
        await apiPost("/api/schedule", { to, kind, text, deliverInSeconds });
        el("sched-text").value = "";
        el("action-drawer").classList.add("hidden");
        showToast("Scheduled message");
        await loadSnapshot();
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e), true);
      }
    });
  }

  function isAskForHuman(m, liveIds) {
    if (m.kind !== "ask") return false;
    if (m.labels && (m.labels.needs_human === "true" || m.labels.needs_human === "1")) return true;
    const to = String(m.to_id || "");
    if (to) {
      if (state.actor && to === state.actor.id) return true;
      if (/^(supervisor|human|user|ui)[:@]/i.test(to) || /^(supervisor|human)$/i.test(to)) return true;
      return false;
    }
    const ch = String(m.channel || "").toLowerCase();
    if (ch === "human" || ch === "supervisor") return true;
    return !ch && liveIds.has(m.from_id);
  }

  function computeAttention(data) {
    const tasks = data.tasks || [];
    const sessions = data.sessions || [];
    const messages = data.messages || [];
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const liveIds = new Set(sessions.map((s) => s.id));

    const waitingHuman = tasks.filter((t) => (t.effective_state || t.status) === "waiting_human");

    const repliedIds = new Set();
    for (const m of messages) {
      if (m.reply_to) repliedIds.add(m.reply_to);
    }
    const unansweredAsks = messages.filter((m) => !repliedIds.has(m.id) && isAskForHuman(m, liveIds)).slice(0, 8);

    const staleClaims = tasks.filter((t) => {
      if ((t.effective_state || t.status) !== "claimed" || !t.claimed_by_id) return false;
      const owner = sessionById.get(t.claimed_by_id);
      return !owner || (owner.age_seconds ?? 0) > STALE_SECONDS;
    });

    const previews = data.transcript_previews && typeof data.transcript_previews === "object"
      ? data.transcript_previews
      : {};
    const erroredSessions = [];
    for (const s of sessions) {
      if ((s.agent || "").toLowerCase() === "node") continue;
      const err = detectSessionError(s, previews[s.id]);
      if (err.isError) erroredSessions.push({ session: s, err });
    }

    return { waitingHuman, unansweredAsks, staleClaims, erroredSessions };
  }

  function groupSessionsByApp(sessions) {
    const groups = new Map();
    for (const s of sessions || []) {
      const app = deriveAppName(s);
      if (!groups.has(app)) groups.set(app, []);
      groups.get(app).push(s);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }

  function buildApprovalCard(t, onInspect) {
    const box = mk("div", "nudge-box");
    const top = mk("div", "nudge-top");
    top.appendChild(mk("span", "nudge-heading", "Task #" + t.id + " · " + t.title));
    top.appendChild(mk("span", "nudge-meta", "ep " + t.epoch + (t.channel ? " · #" + t.channel : "")));
    box.appendChild(top);

    const prompt = t.meta && t.meta.approval && typeof t.meta.approval.prompt === "string"
      ? t.meta.approval.prompt
      : "";
    if (prompt) box.appendChild(mk("p", "nudge-copy", prompt));

    const pendingEdit = t.meta && t.meta.pending_brief_edit && typeof t.meta.pending_brief_edit === "object"
      ? t.meta.pending_brief_edit
      : null;
    if (pendingEdit) {
      const diff = mk("div", "brief-diff");
      const liveCol = mk("div", "brief-diff-col");
      liveCol.appendChild(mk("div", "brief-diff-label", "Live brief"));
      liveCol.appendChild(mk("div", "brief-diff-title", t.title || ""));
      if (t.body) liveCol.appendChild(mk("pre", "brief-diff-body", t.body));
      diff.appendChild(liveCol);

      const propCol = mk("div", "brief-diff-col");
      const editorLabel = pendingEdit.editor_name ? " (" + shortSessionName(pendingEdit.editor_name) + ")" : "";
      propCol.appendChild(mk("div", "brief-diff-label", "Proposed edit" + editorLabel));
      propCol.appendChild(mk("div", "brief-diff-title", pendingEdit.title || t.title || ""));
      if (pendingEdit.body) propCol.appendChild(mk("pre", "brief-diff-body", pendingEdit.body));
      diff.appendChild(propCol);
      box.appendChild(diff);
    }

    const metaLine = mk("div", "muted", "Held by " + (t.claimed_by_name || t.claimed_by_id || (pendingEdit && pendingEdit.editor_name) || "unknown"));
    box.appendChild(metaLine);

    const controls = mk("div", "nudge-controls");
    if (state.supervisor) {
      const noteInput = mk("input", "field");
      noteInput.type = "text";
      noteInput.placeholder = "Optional note for " + (t.claimed_by_name || "agent") + "…";
      controls.appendChild(noteInput);

      const approveBtn = mk("button", "btn-primary", "Approve & wake");
      approveBtn.type = "button";
      approveBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/tasks/" + t.id + "/approve", { note: noteInput.value.trim() || undefined });
          showToast("Approved task #" + t.id);
          await loadSnapshot();
        } catch (e) {
          showToast(e instanceof Error ? e.message : String(e), true);
        }
      });
      controls.appendChild(approveBtn);

      const reopenBtn = mk("button", "btn-subtle", "Reopen");
      reopenBtn.type = "button";
      reopenBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/tasks/" + t.id + "/reject", { reopen: true, note: noteInput.value.trim() || undefined });
          showToast("Reopened task #" + t.id);
          await loadSnapshot();
        } catch (e) {
          showToast(e instanceof Error ? e.message : String(e), true);
        }
      });
      controls.appendChild(reopenBtn);

      const rejectBtn = mk("button", "btn-danger-quiet", "Reject");
      rejectBtn.type = "button";
      rejectBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/tasks/" + t.id + "/reject", { reopen: false, note: noteInput.value.trim() || undefined });
          showToast("Rejected task #" + t.id);
          await loadSnapshot();
        } catch (e) {
          showToast(e instanceof Error ? e.message : String(e), true);
        }
      });
      controls.appendChild(rejectBtn);
    } else {
      controls.appendChild(mk("span", "state-inline state-waiting_human", "waiting_human (start with --supervisor to decide here)"));
    }

    if (onInspect && t.claimed_by_id) {
      if (state.transcriptsEnabled) {
        const chatBtn = mk("button", "text-action", "Chat log");
        chatBtn.type = "button";
        chatBtn.addEventListener("click", () => openSessionChat(t.claimed_by_id));
        controls.appendChild(chatBtn);
      }
      const inspBtn = mk("button", "text-action", "Inspect session");
      inspBtn.type = "button";
      inspBtn.addEventListener("click", () => onInspect(t.claimed_by_id));
      controls.appendChild(inspBtn);
    }
    box.appendChild(controls);
    return box;
  }

  function renderSessionRow(s, info, latestMsgBySession, includeAppPrefix, childCount, workingChildren) {
    const { bucket, heldTask, effTask, isStale, isGhost } = info;
    const preview = state.snapshot && state.snapshot.transcript_previews
      ? state.snapshot.transcript_previews[s.id]
      : null;
    const errInfo = !isGhost ? detectSessionError(s, preview) : { isError: false, title: "", detail: "" };
    const effectiveWorking = bucket === "working" || (workingChildren > 0 && bucket !== "waiting" && !isGhost);
    const rowCls = "agent-row"
      + (effectiveWorking ? " is-working" : bucket === "waiting" ? " is-waiting" : "")
      + (state.view === "detail" && state.selectedSessionId === s.id ? " selected" : "");
    const btn = mk("button", rowCls);
    btn.type = "button";
    btn.addEventListener("click", () => setView("detail", s.id));

    const top = mk("div", "agent-row-top");
    const dotCls = errInfo.isError ? "dot dot-err"
      : effTask === "waiting_human" ? "dot dot-warn"
      : isStale && !isGhost ? "dot dot-err"
      : effectiveWorking ? "dot dot-accent" : "dot dot-idle";
    top.appendChild(mk("span", dotCls));
    const headline = resolveSessionHeadline(s, latestMsgBySession);
    top.appendChild(mk("span", "agent-name", headline));
    const right = mk("span", "agent-right");
    if (effectiveWorking && !errInfo.isError) right.appendChild(mkWorkingDots());
    right.appendChild(mk("span", "agent-age", formatAge(s.age_seconds)));
    top.appendChild(right);
    btn.appendChild(top);

    const act = s.activity ? String(s.activity).trim() : "";
    if (errInfo.isError && errInfo.detail) {
      btn.appendChild(mk("div", "agent-sub", errInfo.detail));
    } else if (s.label && act && act !== s.label && !BOILERPLATE_ACTIVITY_RE.test(act)) {
      btn.appendChild(mk("div", "agent-sub", act));
    } else if (preview && preview.last_text && preview.last_text !== headline) {
      btn.appendChild(mk("div", "agent-sub", preview.last_text));
    }

    const meta = mk("div", "agent-meta");
    const statusText = isGhost ? "stale"
      : errInfo.isError ? "errored"
      : effTask === "waiting_human" ? "waiting"
      : isStale ? "stale"
      : effectiveWorking ? "working"
      : "idle";
    const statusCls = errInfo.isError ? "st-err"
      : effTask === "waiting_human" ? "st-warn"
      : isStale && !isGhost ? "st-err"
      : effectiveWorking ? "st-work" : "";
    meta.appendChild(mk("span", statusCls, statusText));
    const bits = [];
    if (includeAppPrefix) bits.push(deriveAppName(s));
    const shortName = shortSessionName(s.name);
    if (!includeAppPrefix || !shortName.startsWith(deriveAppName(s) + "#")) {
      bits.push(shortName);
    } else {
      bits[bits.length - 1] = shortName;
    }
    const mdl = shortModelName(s.model);
    if (mdl) bits.push(mdl);
    if (s.agent) bits.push(s.agent);
    if (s.role) bits.push("role:" + s.role);
    if (s.seat) bits.push("seat:" + s.seat);
    if (s.repo) bits.push(s.branch ? s.repo + "@" + s.branch : s.repo);
    const locks = state.snapshot && state.snapshot.reservations && Array.isArray(state.snapshot.reservations[s.id])
      ? state.snapshot.reservations[s.id]
      : null;
    if (locks && locks.length > 0) bits.push("locks:" + locks.slice(0, 2).join(","));
    if (childCount > 0) bits.push(childCount + (childCount === 1 ? " subagent" : " subagents"));
    if (heldTask) bits.push("#" + heldTask.id);
    meta.appendChild(mk("span", "", " · " + bits.join(" · ")));
    btn.appendChild(meta);
    return btn;
  }

  function renderSubagentRow(item, latestMsgBySession) {
    const { s, info } = item;
    const { bucket, heldTask, effTask, isStale } = info;
    const cls = "subagent-row"
      + (bucket === "working" ? " is-working" : "")
      + (state.view === "detail" && state.selectedSessionId === s.id ? " selected" : "");
    const btn = mk("button", cls);
    btn.type = "button";
    btn.addEventListener("click", () => setView("detail", s.id));

    const top = mk("div", "agent-row-top");
    const dotCls = effTask === "waiting_human" ? "dot dot-warn"
      : isStale ? "dot dot-err"
      : bucket === "working" ? "dot dot-accent" : "dot dot-idle";
    top.appendChild(mk("span", dotCls));
    top.appendChild(mk("span", "subagent-name", resolveSessionHeadline(s, latestMsgBySession)));
    const right = mk("span", "agent-right");
    if (bucket === "working") right.appendChild(mkWorkingDots());
    right.appendChild(mk("span", "agent-age", formatAge(s.age_seconds)));
    top.appendChild(right);
    btn.appendChild(top);

    const bits = [shortSessionName(s.name)];
    const mdl = shortModelName(s.model);
    if (mdl) bits.push(mdl);
    if (heldTask) bits.push("#" + heldTask.id);
    btn.appendChild(mk("div", "subagent-meta", bits.join(" · ")));
    return btn;
  }

  function renderSessionTree(tree, latestMsgBySession, includeAppPrefix) {
    const wrap = mk("div", "session-tree");
    wrap.appendChild(
      renderSessionRow(
        tree.parent.s,
        tree.parent.info,
        latestMsgBySession,
        includeAppPrefix,
        tree.children.length,
        tree.workingChildren,
      ),
    );
    if (tree.children.length > 0) {
      const sub = mk("div", "subagent-tree");
      sub.dataset.parentId = tree.parent.s.id;
      for (const child of tree.children) {
        sub.appendChild(renderSubagentRow(child, latestMsgBySession));
      }
      wrap.appendChild(sub);
    }
    return wrap;
  }

  function renderStaleSection(container, staleGhosts, latestMsgBySession) {
    if (!staleGhosts || staleGhosts.length === 0) return;
    const details = mk("details", "stale-group");
    details.dataset.statusGroup = "stale";
    const summary = mk("summary", "stale-summary");
    summary.appendChild(mk("span", "", "Stale (>5m)"));
    summary.appendChild(mk("span", "app-sub", String(staleGhosts.length)));
    details.appendChild(summary);
    const list = mk("div", "stale-list");
    for (const item of staleGhosts) {
      list.appendChild(renderSessionRow(item.s, item.info, latestMsgBySession, true, 0, 0));
    }
    details.appendChild(list);
    container.appendChild(details);
  }

  function renderRosterInto(container, data) {
    container.replaceChildren();
    const sessions = data.sessions || [];
    if (sessions.length === 0) {
      container.appendChild(mk("div", "muted", "No live sessions."));
      return;
    }
    const taskByOwner = buildTaskOwnerMap(data.tasks);
    const latestMsgBySession = buildLatestMsgMap(data.messages);
    const { trees, staleGhosts } = buildSessionTrees(sessions, taskByOwner);

    if (state.rosterGroupBy === "status") {
      const buckets = [
        { key: "waiting", title: "Waiting on supervisor", cls: "app-label app-label-waiting" },
        { key: "working", title: "Working", cls: "app-label app-label-working" },
        { key: "idle", title: "Idle", cls: "app-label app-label-idle" },
      ];
      for (const b of buckets) {
        const items = trees
          .filter((tr) => tr.groupBucket === b.key)
          .sort((a, c) => a.minAge - c.minAge);
        if (items.length === 0) continue;
        const grp = mk("div", "app-group");
        grp.dataset.statusGroup = b.key;
        const lbl = mk("div", b.cls);
        lbl.appendChild(mk("span", "", b.title));
        lbl.appendChild(mk("span", "app-sub", String(items.length)));
        grp.appendChild(lbl);
        for (const tr of items) {
          grp.appendChild(renderSessionTree(tr, latestMsgBySession, true));
        }
        container.appendChild(grp);
      }
      renderStaleSection(container, staleGhosts, latestMsgBySession);
      return;
    }

    const bucketRank = { waiting: 0, working: 1, idle: 2 };
    const byApp = new Map();
    for (const tr of trees) {
      const app = deriveAppName(tr.parent.s);
      if (!byApp.has(app)) byApp.set(app, []);
      byApp.get(app).push(tr);
    }
    const appEntries = [...byApp.entries()].map(([app, groupTrees]) => {
      groupTrees.sort((a, b) => bucketRank[a.groupBucket] - bucketRank[b.groupBucket] || a.minAge - b.minAge);
      const bestRank = groupTrees.length ? bucketRank[groupTrees[0].groupBucket] : 2;
      return { app, trees: groupTrees, bestRank };
    });
    appEntries.sort((a, b) => a.bestRank - b.bestRank || a.app.localeCompare(b.app));

    for (const { app, trees: groupTrees } of appEntries) {
      const grp = mk("div", "app-group");
      const lbl = mk("div", "app-label");
      lbl.appendChild(mk("span", "", app));
      lbl.appendChild(mk("span", "app-sub", groupTrees.length + (groupTrees.length === 1 ? " session" : " sessions")));
      grp.appendChild(lbl);
      for (const tr of groupTrees) {
        grp.appendChild(renderSessionTree(tr, latestMsgBySession, false));
      }
      container.appendChild(grp);
    }
    renderStaleSection(container, staleGhosts, latestMsgBySession);
  }

  function renderChannels(channels) {
    const box = el("channel-list");
    if (!box) return;
    box.replaceChildren();
    if (el("clear-channel")) el("clear-channel").classList.toggle("hidden", !state.channel);
    if (!channels || channels.length === 0) {
      box.appendChild(mk("div", "muted", "No channels yet."));
      return;
    }
    for (const c of channels) {
      const btn = mk("button", "channel-btn" + (state.channel === c.channel ? " active" : ""));
      btn.type = "button";
      btn.appendChild(mk("span", "", "#" + c.channel));
      btn.appendChild(mk("span", "count", String(c.count)));
      btn.addEventListener("click", () => {
        state.channel = state.channel === c.channel ? "" : c.channel;
        if (el("filter-channel")) el("filter-channel").value = state.channel;
        setView("messages", null);
        void loadSnapshot();
      });
      box.appendChild(btn);
    }
  }

  function renderInbox(data) {
    const { waitingHuman, unansweredAsks, staleClaims, erroredSessions } = computeAttention(data);
    const total = waitingHuman.length + erroredSessions.length + unansweredAsks.length + staleClaims.length;
    const countEl = el("nav-inbox-count");
    if (countEl) {
      countEl.textContent = String(total);
      countEl.className = total > 0 ? "count count-warn" : "count";
    }
    if (el("inbox-attention-meta")) {
      el("inbox-attention-meta").textContent = total + (total === 1 ? " item" : " items");
    }

    const approvalStrip = el("approval-strip");
    approvalStrip.replaceChildren();
    for (const t of waitingHuman) {
      approvalStrip.appendChild(buildApprovalCard(t, (sid) => setView("detail", sid)));
    }

    const errorsBox = el("inbox-errors");
    if (errorsBox) {
      errorsBox.replaceChildren();
      for (const { session: s, err } of erroredSessions.slice(0, 6)) {
        const box = mk("div", "nudge-box error-box");
        const top = mk("div", "nudge-top");
        top.appendChild(mk("span", "nudge-heading", deriveAppName(s) + " · " + err.title));
        const rightWrap = mk("span", "section-head-right");
        rightWrap.appendChild(mk("span", "pill-err", "Errored"));
        rightWrap.appendChild(mk("span", "nudge-meta", formatAge(s.age_seconds) + " ago"));
        top.appendChild(rightWrap);
        box.appendChild(top);

        const subBits = [s.agent || null, s.host || null, shortModelName(s.model) || null, shortSessionName(s.name)].filter(Boolean);
        box.appendChild(mk("div", "muted", subBits.join(" · ")));
        box.appendChild(mk("p", "nudge-copy", err.detail));

        const controls = mk("div", "nudge-controls");
        if (state.transcriptsEnabled) {
          const chatBtn = mk("button", "btn-subtle", "Open Chat Log");
          chatBtn.type = "button";
          chatBtn.addEventListener("click", () => openSessionChat(s.id));
          controls.appendChild(chatBtn);
        }
        if (state.supervisor) {
          const steerBtn = mk("button", "btn-subtle", "Steer");
          steerBtn.type = "button";
          steerBtn.addEventListener("click", () => openSessionSteer(s.id));
          controls.appendChild(steerBtn);
        }
        const inspectBtn = mk("button", "text-action", "Inspect session");
        inspectBtn.type = "button";
        inspectBtn.addEventListener("click", () => setView("detail", s.id));
        controls.appendChild(inspectBtn);
        box.appendChild(controls);
        errorsBox.appendChild(box);
      }
    }

    const asksBox = el("inbox-asks");
    asksBox.replaceChildren();
    for (const m of unansweredAsks) {
      const box = mk("div", "nudge-box");
      const top = mk("div", "nudge-top");
      const targetDesc = m.to_id
        ? resolvePeerName(m.to_id)
        : (m.channel ? "#" + m.channel : "all");
      top.appendChild(mk("span", "nudge-heading", "#" + m.id + " ask · " + shortSessionName(m.from_name) + " → " + targetDesc));
      top.appendChild(mk("span", "nudge-meta", (m.channel ? "#" + m.channel + " · " : "") + formatTimeOnly(m.ts)));
      box.appendChild(top);
      box.appendChild(mk("p", "nudge-copy", m.text));
      const controls = mk("div", "nudge-controls");
      if (state.supervisor) {
        const replyInput = mk("input", "field");
        replyInput.type = "text";
        replyInput.placeholder = "Reply to " + m.from_name + "…";
        controls.appendChild(replyInput);

        const replyBtn = mk("button", "btn-primary", "Reply");
        replyBtn.type = "button";
        replyBtn.addEventListener("click", async () => {
          const text = replyInput.value.trim();
          if (!text) return;
          try {
            const to = m.to_id ? m.from_id : (m.channel ? "#" + m.channel : m.from_id);
            await apiPost("/api/send", { to, kind: "reply", text, replyTo: m.id, channel: m.channel || undefined });
            replyInput.value = "";
            showToast("Replied to #" + m.id);
            await loadSnapshot();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        controls.appendChild(replyBtn);

        const ackBtn = mk("button", "btn-subtle", "ack");
        ackBtn.type = "button";
        ackBtn.addEventListener("click", async () => {
          try {
            await apiPost("/api/react", { messageId: m.id, reaction: "ack" });
            showToast("Acked #" + m.id);
            await loadSnapshot();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        controls.appendChild(ackBtn);
      }
      const openBtn = mk("button", "text-action", "Inspect session");
      openBtn.type = "button";
      openBtn.addEventListener("click", () => setView("detail", m.from_id));
      controls.appendChild(openBtn);
      box.appendChild(controls);
      asksBox.appendChild(box);
    }

    const staleBox = el("inbox-stale");
    staleBox.replaceChildren();
    for (const t of staleClaims) {
      const box = mk("div", "nudge-box stale-box");
      const top = mk("div", "nudge-top");
      top.appendChild(mk("span", "nudge-heading", "Stale claim on #" + t.id + " · " + t.title));
      top.appendChild(mk("span", "nudge-meta", formatCountdown(t.lease_expires_at)));
      box.appendChild(top);
      box.appendChild(mk("p", "nudge-copy", "Held by " + (t.claimed_by_name || t.claimed_by_id) + " (heartbeat silent > " + STALE_SECONDS + "s)."));
      if (state.supervisor) {
        const controls = mk("div", "nudge-controls");
        const relBtn = mk("button", "btn-subtle", "Release #" + t.id);
        relBtn.type = "button";
        relBtn.addEventListener("click", async () => {
          try {
            await apiPost("/api/tasks/" + t.id + "/release", { epoch: t.epoch });
            showToast("Released task #" + t.id);
            await loadSnapshot();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        controls.appendChild(relBtn);
        box.appendChild(controls);
      }
      staleBox.appendChild(box);
    }

    if (el("inbox-empty")) el("inbox-empty").classList.toggle("hidden", total > 0);

    // Live sessions grouped by workspace summary (excludes stale ghosts and nests subagents cleanly)
    const appsList = el("inbox-apps-list");
    appsList.replaceChildren();
    const sessions = data.sessions || [];
    const taskByOwner = buildTaskOwnerMap(data.tasks);
    const { trees, staleGhosts, liveCount } = buildSessionTrees(sessions, taskByOwner);
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const nodeIds = new Set(nodes.map((n) => n.id));
    const agentTrees = trees.filter((tr) => !nodeIds.has(tr.parent.s.id) && tr.parent.s.agent !== "node");
    const agentCount = agentTrees.length > 0 ? agentTrees.length : Math.max(0, liveCount - nodes.length);
    const workingCount = agentTrees.filter((tr) => tr.groupBucket === "working" || tr.groupBucket === "waiting").length;
    const totalBusySlots = nodes.reduce((acc, n) => acc + (n.telemetry ? n.telemetry.slots_busy : 0), 0);
    const totalMaxSlots = nodes.reduce((acc, n) => acc + (n.telemetry ? n.telemetry.slots_max : 0), 0);
    const nowMs = Date.now();
    const runningTasks = (data.tasks || [])
      .filter((t) => {
        if (t.status !== "claimed") return false;
        if (!t.lease_expires_at) return true;
        const exp = Date.parse(t.lease_expires_at);
        return Number.isNaN(exp) || exp > nowMs;
      })
      .sort((a, b) => (Date.parse(a.lease_expires_at || "") || 0) - (Date.parse(b.lease_expires_at || "") || 0));

    // Fleet Pulse strip (glanceable mobile + desktop overview)
    const pulseAgentsVal = el("pulse-agents-val");
    const pulseAgentsSub = el("pulse-agents-sub");
    if (pulseAgentsVal) {
      pulseAgentsVal.textContent = String(agentCount);
      pulseAgentsVal.className = workingCount > 0 ? "pulse-val pulse-accent" : "pulse-val";
    }
    if (pulseAgentsSub) {
      if (workingCount > 0 && erroredSessions.length > 0) {
        pulseAgentsSub.textContent = workingCount + " work · " + erroredSessions.length + " err";
      } else if (workingCount > 0) {
        pulseAgentsSub.textContent = workingCount + " working";
      } else if (erroredSessions.length > 0) {
        pulseAgentsSub.textContent = erroredSessions.length + " errored";
      } else {
        pulseAgentsSub.textContent = agentCount > 0 ? "all idle" : "none live";
      }
    }
    const pulseNodesVal = el("pulse-nodes-val");
    const pulseNodesSub = el("pulse-nodes-sub");
    if (pulseNodesVal) {
      pulseNodesVal.textContent = String(nodes.length);
      pulseNodesVal.className = totalBusySlots > 0 ? "pulse-val pulse-accent" : "pulse-val";
    }
    if (pulseNodesSub) {
      pulseNodesSub.textContent = nodes.length > 0 ? "slots " + totalBusySlots + "/" + totalMaxSlots : "local only";
    }
    const pulseTasksVal = el("pulse-tasks-val");
    const pulseTasksSub = el("pulse-tasks-sub");
    if (pulseTasksVal) {
      pulseTasksVal.textContent = String(runningTasks.length + waitingHuman.length);
      pulseTasksVal.className =
        waitingHuman.length > 0
          ? "pulse-val pulse-warn"
          : runningTasks.length > 0
            ? "pulse-val pulse-accent"
            : "pulse-val";
    }
    if (pulseTasksSub) {
      if (runningTasks.length > 0 && waitingHuman.length > 0) {
        pulseTasksSub.textContent = runningTasks.length + " run · " + waitingHuman.length + " hold";
      } else if (runningTasks.length > 0) {
        pulseTasksSub.textContent = runningTasks.length + " running";
      } else if (waitingHuman.length > 0) {
        pulseTasksSub.textContent = waitingHuman.length + " waiting";
      } else {
        pulseTasksSub.textContent = "all clear";
      }
    }

    // Running tasks quick list inside Overview / Inbox
    const runSec = el("inbox-running-sec");
    const runList = el("inbox-running-list");
    const runMeta = el("inbox-running-meta");
    if (runSec && runList) {
      runList.replaceChildren();
      if (runningTasks.length === 0) {
        runSec.classList.add("hidden");
      } else {
        runSec.classList.remove("hidden");
        if (runMeta) runMeta.textContent = runningTasks.length + " running";
        for (const t of runningTasks.slice(0, 6)) {
          const btn = mk("button", "flat-row flat-row-btn");
          btn.type = "button";
          const top = mk("div", "flat-row-top");
          const left = mk("div", "run-row-left");
          left.appendChild(mk("span", "dot dot-accent"));
          left.appendChild(mk("span", "flat-row-title", "#" + t.id + " · " + t.title));
          top.appendChild(left);
          if (t.lease_expires_at) {
            const timer = mk("span", "section-meta lease-timer", formatCountdown(t.lease_expires_at));
            timer.dataset.expires = t.lease_expires_at;
            top.appendChild(timer);
          }
          btn.appendChild(top);
          const ownerLabel = t.claimed_by_name ? shortSessionName(t.claimed_by_name) : (t.claimed_by_id || "claimed");
          const subBits = [ownerLabel];
          if (t.channel) subBits.push("#" + t.channel);
          btn.appendChild(mk("div", "flat-row-sub", subBits.join(" · ")));
          btn.addEventListener("click", () => {
            if (t.claimed_by_id && (data.sessions || []).some((s) => s.id === t.claimed_by_id)) {
              setView("detail", t.claimed_by_id);
            } else {
              setView("tasks");
            }
          });
          runList.appendChild(btn);
        }
      }
    }

    const liveMeta = staleGhosts.length > 0 ? liveCount + " live · " + staleGhosts.length + " stale" : liveCount + " live";
    if (el("inbox-apps-meta")) el("inbox-apps-meta").textContent = liveMeta;
    if (el("mobile-apps-meta")) el("mobile-apps-meta").textContent = liveMeta;
    if (trees.length === 0) {
      appsList.appendChild(mk("div", "empty-note", "No active sessions registered."));
      return;
    }
    const latestMsgBySession = buildLatestMsgMap(data.messages);
    const previews = data.transcript_previews && typeof data.transcript_previews === "object"
      ? data.transcript_previews
      : {};
    const byWorkspace = new Map();
    for (const tr of trees) {
      const ws = deriveAppName(tr.parent.s);
      if (!byWorkspace.has(ws)) byWorkspace.set(ws, []);
      byWorkspace.get(ws).push(tr);
    }
    const appSummaries = [...byWorkspace.entries()].map(([app, wsTrees]) => {
      const waiting = wsTrees.filter((tr) => tr.groupBucket === "waiting").length;
      const working = wsTrees.filter((tr) => tr.groupBucket === "working").length;
      const idle = wsTrees.filter((tr) => tr.groupBucket === "idle").length;
      const errored = wsTrees.filter((tr) => detectSessionError(tr.parent.s, previews[tr.parent.s.id]).isError).length;
      const subagents = wsTrees.reduce((acc, tr) => acc + tr.children.length, 0);
      const rank = errored > 0 ? 0 : waiting > 0 ? 1 : working > 0 ? 2 : 3;
      return { app, wsTrees, waiting, working, idle, errored, subagents, rank };
    });
    appSummaries.sort((a, b) => a.rank - b.rank || a.app.localeCompare(b.app));

    const activeApps = appSummaries.filter((a) => a.waiting > 0 || a.working > 0 || a.errored > 0);
    const idleApps = appSummaries.filter((a) => a.waiting === 0 && a.working === 0 && a.errored === 0);
    const toggleIdleBtn = el("inbox-toggle-idle");
    if (toggleIdleBtn) {
      if (activeApps.length > 0 && idleApps.length > 0) {
        toggleIdleBtn.classList.remove("hidden");
        toggleIdleBtn.textContent = state.showIdleApps
          ? "Hide " + idleApps.length + " idle"
          : "Show " + idleApps.length + " idle";
        toggleIdleBtn.setAttribute("aria-pressed", String(state.showIdleApps));
      } else {
        toggleIdleBtn.classList.add("hidden");
      }
    }
    const visibleApps = activeApps.length > 0 && !state.showIdleApps ? activeApps : appSummaries;

    for (const { app, wsTrees, waiting, working, idle, errored, subagents } of visibleApps) {
      const primaryTree =
        wsTrees.find((tr) => detectSessionError(tr.parent.s, previews[tr.parent.s.id]).isError) ||
        wsTrees.find((tr) => tr.groupBucket === "waiting") ||
        wsTrees.find((tr) => tr.groupBucket === "working") ||
        wsTrees[0];
      const primary = primaryTree.parent.s;
      const preview = previews[primary.id] || null;
      const hosts = [...new Set(wsTrees.map((tr) => tr.parent.s.host))].join(", ");
      const row = mk("div", "flat-row flat-row-btn");
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      row.addEventListener("click", () => setView("detail", primary.id));
      row.addEventListener("keydown", (ev) => {
        if (ev.target !== row) return;
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          setView("detail", primary.id);
        }
      });

      const top = mk("div", "flat-row-top");
      const left = mk("span", "agent-row-top");
      const dotCls = errored > 0 ? "dot dot-err" : waiting > 0 ? "dot dot-warn" : working > 0 ? "dot dot-accent" : "dot dot-idle";
      left.appendChild(mk("span", dotCls));
      left.appendChild(mk("span", "flat-row-title", app));
      top.appendChild(left);
      const summary = [
        errored > 0 ? errored + " errored" : null,
        waiting > 0 ? waiting + " waiting" : null,
        working > 0 ? working + " working" : null,
        subagents > 0 ? subagents + (subagents === 1 ? " subagent" : " subagents") : null,
        idle > 0 ? idle + " idle" : null,
      ].filter(Boolean).join(" · ");
      const right = mk("span", "agent-right");
      if (working > 0) right.appendChild(mkWorkingDots());
      const stCls = errored > 0 ? "agent-age st-err" : waiting > 0 ? "agent-age st-warn" : working > 0 ? "agent-age st-work" : "agent-age";
      right.appendChild(mk("span", stCls, summary));
      top.appendChild(right);
      row.appendChild(top);

      const subMeta = [
        hosts,
        primary.branch ? primary.branch : null,
        wsTrees.map((tr) => shortSessionName(tr.parent.s.name)).join(", "),
      ].filter(Boolean).join(" · ");
      row.appendChild(mk("div", "flat-row-sub", subMeta));

      const primaryHeadline = resolveSessionHeadline(primary, latestMsgBySession);
      if (primaryHeadline && primaryHeadline !== shortSessionName(primary.name)) {
        row.appendChild(mk("div", "flat-row-body", primaryHeadline));
      }

      if (preview && preview.last_text && preview.last_text !== primaryHeadline) {
        const prefix = preview.last_role === "user" ? "You: " : "";
        row.appendChild(
          mk("div", preview.is_error ? "preview-quote preview-quote-err" : "preview-quote", prefix + "“" + preview.last_text + "”"),
        );
      }

      if (preview && Array.isArray(preview.tools) && preview.tools.length > 0) {
        const pills = mk("div", "tool-pills");
        for (const tc of preview.tools.slice(0, 3)) {
          const suffix = tc.status === "ok" ? " ✓" : tc.status === "error" ? " ✕" : "";
          const cls = tc.status === "ok" ? "tool-pill tool-pill-ok" : tc.status === "error" ? "tool-pill tool-pill-err" : "tool-pill";
          pills.appendChild(mk("span", cls, tc.label + suffix));
        }
        row.appendChild(pills);
      }

      if (state.transcriptsEnabled && preview) {
        const foot = mk("div", "flat-row-foot");
        foot.appendChild(mk("span", "section-meta", preview.harness + " · " + preview.turn_count_hint + " turns"));
        const chatLink = mk("button", "text-action", "Chat log");
        chatLink.type = "button";
        chatLink.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openSessionChat(primary.id);
        });
        foot.appendChild(chatLink);
        row.appendChild(foot);
      }

      appsList.appendChild(row);
    }
  }

  function renderAttachmentTiles(container, messages) {
    container.replaceChildren();
    const items = [];
    for (const m of messages) {
      const atts = m.meta && Array.isArray(m.meta.attachments) ? m.meta.attachments : [];
      for (let idx = 0; idx < atts.length; idx++) {
        items.push({ msgId: m.id, idx, att: atts[idx] });
      }
    }
    for (const { msgId, idx, att } of items.slice(0, 6)) {
      const url = "/api/attachment/" + encodeURIComponent(String(msgId)) + "/" + idx;
      const tile = mk("a", "artifact-tile");
      tile.href = url;
      tile.target = "_blank";
      tile.rel = "noopener noreferrer";
      if (/^image\/(png|jpeg|webp|gif)$/i.test(att.mime || "")) {
        const img = mk("img", "attach-preview");
        img.src = url;
        img.alt = att.name || "attachment";
        tile.appendChild(img);
      }
      const foot = mk("div", "artifact-foot");
      foot.appendChild(mk("span", "", att.name || ("attachment #" + idx)));
      foot.appendChild(mk("span", "", Math.max(1, Math.round((att.size || 0) / 1024)) + " KB"));
      tile.appendChild(foot);
      container.appendChild(tile);
    }
    return items.length;
  }

  function renderTaskRow(t) {
    const eff = t.effective_state || t.status;
    const li = mk("li", "task-row");
    const main = mk("span", "task-main " + (eff === "completed" ? "task-done" : (eff === "claimed" || eff === "waiting_human") ? "task-active" : "task-blocked"));
    const icoId = eff === "completed" ? "ico-done" : eff === "waiting_human" ? "ico-pause" : eff === "claimed" ? "ico-active" : "ico-open";
    const icoCls = eff === "completed" ? "ico-ok" : eff === "waiting_human" ? "ico-warn" : eff === "claimed" ? "ico-accent" : "ico-muted";
    main.appendChild(mkIcon(icoId, icoCls));
    main.appendChild(mk("span", "task-id", "#" + t.id));
    main.appendChild(mk("span", "task-title-text", t.title));
    li.appendChild(main);

    const right = mk("span", "task-right");
    const prov = t.meta && t.meta.provenance && typeof t.meta.provenance === "object" ? t.meta.provenance : null;
    if (prov && prov.for) {
      right.appendChild(mk("span", "meta-chip task-prov-chip", "for " + prov.for));
    } else if (
      (eff === "open" || eff === "ready") &&
      prov &&
      prov.released_by &&
      prov.released_by.id &&
      prov.released_by.id !== t.created_by_id
    ) {
      right.appendChild(mk("span", "meta-chip task-prov-chip", "pool ← " + shortSessionName(prov.released_by.name || prov.released_by.id)));
    }
    if (t.channel) right.appendChild(mk("span", "", "#" + t.channel));
    if (eff === "claimed") {
      right.appendChild(mk("span", "", "by " + (t.claimed_by_name || t.claimed_by_id || "-")));
      const timer = mk("span", "lease-timer", formatCountdown(t.lease_expires_at));
      timer.dataset.expires = t.lease_expires_at || "";
      right.appendChild(timer);
      if (state.supervisor) {
        const rel = mk("button", "ghost-btn btn-inline", "Release");
        rel.type = "button";
        rel.addEventListener("click", async () => {
          try {
            await apiPost("/api/tasks/" + t.id + "/release", { epoch: t.epoch });
            showToast("Released task #" + t.id);
            await loadSnapshot();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        right.appendChild(rel);

        if (t.labels && t.labels.kind === "offload") {
          const canBtn = mk("button", "btn-danger-quiet btn-inline", "Cancel");
          canBtn.type = "button";
          canBtn.addEventListener("click", async () => {
            try {
              await apiPost("/api/tasks/" + t.id + "/cancel", {});
              showToast("Cancelled task #" + t.id);
              await loadSnapshot();
            } catch (e) {
              showToast(e instanceof Error ? e.message : String(e), true);
            }
          });
          right.appendChild(canBtn);
        }
      }
    } else if (eff === "waiting_human") {
      right.appendChild(mk("span", "state-waiting_human", "waiting_human · ep " + t.epoch));
      if (state.supervisor) {
        const appBtn = mk("button", "btn-primary btn-inline", "Approve");
        appBtn.type = "button";
        appBtn.addEventListener("click", async () => {
          try {
            await apiPost("/api/tasks/" + t.id + "/approve", {});
            showToast("Approved task #" + t.id);
            await loadSnapshot();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        right.appendChild(appBtn);
      }
    } else if (eff === "blocked" && Array.isArray(t.needs) && t.needs.length) {
      right.appendChild(mk("span", "", "needs " + t.needs.map((n) => "#" + n).join(",")));
    } else {
      right.appendChild(mk("span", "state-" + eff, eff));
    }
    li.appendChild(right);
    return li;
  }

  // ── Quiet Structured-Payload Block Reader (Slice 3) ─────────────────────────

  const JV_MAX_DEPTH = 12;
  const JV_ARRAY_PAGE = 50;
  const JV_TRUNC_THRESHOLD = 48;

  function copyPlainText(text, label) {
    const raw = String(text);
    state.lastCopiedText = raw;
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        const res = navigator.clipboard.writeText(raw);
        if (res && typeof res.then === "function") {
          res.then(() => showToast("Copied " + (label || "value"))).catch(() => showToast("Copied " + (label || "value")));
          return;
        }
      } catch {}
    }
    showToast("Copied " + (label || "value"));
  }

  function isSafeHttpUrl(raw) {
    const s = String(raw || "").trim();
    if (!s || /[\x00-\x1f\s]/.test(s)) return false;
    const httpPrefix = "http" + "://";
    const httpsPrefix = "https" + "://";
    const low = s.toLowerCase();
    if (!low.startsWith(httpPrefix) && !low.startsWith(httpsPrefix)) return false;
    if (typeof URL === "function") {
      try {
        const u = new URL(s);
        return u.protocol === "https:" || u.protocol === "http:";
      } catch {
        return false;
      }
    }
    return s.length > httpsPrefix.length;
  }

  function hasUnsafeJsonInteger(raw) {
    let inStr = false;
    let esc = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === "-" || (ch >= "0" && ch <= "9")) {
        const prev = i > 0 ? raw[i - 1] : "";
        if (prev && /[a-zA-Z0-9_.]/.test(prev)) continue;
        let j = i;
        if (raw[j] === "-") j++;
        const intStart = j;
        while (j < raw.length && raw[j] >= "0" && raw[j] <= "9") j++;
        const intLen = j - intStart;
        const nextCh = j < raw.length ? raw[j] : "";
        if (intLen >= 16 && nextCh !== "." && nextCh !== "e" && nextCh !== "E") {
          const tok = raw.slice(i, j);
          const num = Number(tok);
          if (!Number.isSafeInteger(num) || String(num) !== tok) return true;
        }
        i = j - 1;
      }
    }
    return false;
  }

  function inspectJsonInString(str) {
    if (typeof str !== "string" || str.length < 2 || str.length > 16384) return null;
    const trimmed = str.trim();
    const isObj = trimmed.startsWith("{") && trimmed.endsWith("}");
    const isArr = trimmed.startsWith("[") && trimmed.endsWith("]");
    if (!isObj && !isArr) return null;
    if (hasUnsafeJsonInteger(trimmed)) return { kind: "unsafe_int" };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") return { kind: "json", value: parsed };
    } catch {}
    return null;
  }

  function hasMarkdownCues(str) {
    if (typeof str !== "string" || !str.includes("\n")) return false;
    return (
      /^#{1,6}\s+\S/m.test(str) ||
      /^\x60{3}/m.test(str) ||
      /^\s*[-*+]\s+\S/m.test(str) ||
      /^\s*\d+\.\s+\S/m.test(str) ||
      /\[[^\]\n]+\]\([^)\s]+\)/.test(str) ||
      /\x60[^\x60\n]+\x60/.test(str)
    );
  }

  function middleTruncateToken(str) {
    if (typeof str !== "string" || str.length <= JV_TRUNC_THRESHOLD || /\s/.test(str)) return null;
    if (str.includes("/")) {
      const parts = str.split("/");
      const tail = parts[parts.length - 1] || parts[parts.length - 2] || "";
      if (tail && tail.length < str.length - 12) {
        const prefixBudget = Math.max(10, Math.min(22, JV_TRUNC_THRESHOLD - tail.length - 3));
        const candidate = str.slice(0, prefixBudget) + "…/" + tail;
        if (candidate.length < str.length) return candidate;
      }
    }
    return str.slice(0, 18) + "…" + str.slice(-12);
  }

  function appendInlineMarkdown(parent, text) {
    const src = String(text || "");
    let i = 0;
    let buf = "";
    const flush = () => {
      if (buf) {
        parent.appendChild(mk("span", "", buf));
        buf = "";
      }
    };
    while (i < src.length) {
      if (src[i] === "\x60") {
        const end = src.indexOf("\x60", i + 1);
        if (end > i + 1) {
          flush();
          parent.appendChild(mk("code", "md-inline", src.slice(i + 1, end)));
          i = end + 1;
          continue;
        }
      }
      if (src[i] === "[") {
        const closeBracket = src.indexOf("]", i + 1);
        if (closeBracket > i + 1 && src[closeBracket + 1] === "(") {
          const closeParen = src.indexOf(")", closeBracket + 2);
          if (closeParen > closeBracket + 2) {
            const label = src.slice(i + 1, closeBracket);
            const url = src.slice(closeBracket + 2, closeParen).trim();
            flush();
            if (isSafeHttpUrl(url)) {
              const a = mk("a", "md-link", label);
              a.href = url;
              a.target = "_blank";
              a.rel = "noopener noreferrer";
              parent.appendChild(a);
            } else {
              parent.appendChild(mk("span", "", src.slice(i, closeParen + 1)));
            }
            i = closeParen + 1;
            continue;
          }
        }
      }
      if (src[i] === "*" && src[i + 1] === "*") {
        const end = src.indexOf("**", i + 2);
        if (end > i + 2) {
          flush();
          parent.appendChild(mk("strong", "", src.slice(i + 2, end)));
          i = end + 2;
          continue;
        }
      }
      if (src[i] === "*" && src[i + 1] !== "*") {
        const end = src.indexOf("*", i + 1);
        if (end > i + 1) {
          flush();
          parent.appendChild(mk("em", "", src.slice(i + 1, end)));
          i = end + 1;
          continue;
        }
      }
      buf += src[i];
      i++;
    }
    flush();
  }

  function renderMarkdownDom(raw) {
    const wrap = mk("div", "md-render");
    const lines = String(raw || "").split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\x60{3}/.test(line.trim())) {
        const codeLines = [];
        i++;
        while (i < lines.length && !/^\x60{3}/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        const pre = mk("pre", "md-code");
        pre.appendChild(mk("code", "", codeLines.join("\n")));
        wrap.appendChild(pre);
        continue;
      }
      const headMatch = /^(#{1,4})\s+(.+)$/.exec(line);
      if (headMatch) {
        const lvl = headMatch[1].length;
        const hd = mk("div", "md-h md-h-" + lvl);
        appendInlineMarkdown(hd, headMatch[2].trim());
        wrap.appendChild(hd);
        i++;
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const ul = mk("ul", "md-list");
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const li = mk("li", "");
          appendInlineMarkdown(li, lines[i].replace(/^\s*[-*+]\s+/, ""));
          ul.appendChild(li);
          i++;
        }
        wrap.appendChild(ul);
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = mk("ol", "md-list");
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = mk("li", "");
          appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ""));
          ol.appendChild(li);
          i++;
        }
        wrap.appendChild(ol);
        continue;
      }
      if (!line.trim()) {
        i++;
        continue;
      }
      const p = mk("p", "md-p");
      appendInlineMarkdown(p, line);
      wrap.appendChild(p);
      i++;
    }
    return wrap;
  }

  function isScalarValue(v) {
    return v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  }

  function formatScalarCompact(v) {
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    if (typeof v === "string") {
      if (v.length > 26) return JSON.stringify(v.slice(0, 23) + "…");
      return JSON.stringify(v);
    }
    return String(v);
  }

  function compactContainerPreview(val) {
    if (Array.isArray(val)) {
      if (val.length === 0) return "[]";
      if (val.length <= 3 && val.every(isScalarValue)) {
        const s = "[" + val.map(formatScalarCompact).join(", ") + "]";
        if (s.length <= 60) return s;
      }
      return null;
    }
    if (val && typeof val === "object") {
      const entries = Object.entries(val);
      if (entries.length === 0) return "{}";
      if (entries.length <= 3 && entries.every(([, v]) => isScalarValue(v))) {
        const s = "{ " + entries.map(([k, v]) => k + ": " + formatScalarCompact(v)).join(", ") + " }";
        if (s.length <= 60) return s;
      }
    }
    return null;
  }

  function summarizeObjectKeys(obj) {
    const keys = Object.keys(obj || {});
    if (keys.length === 0) return "{}";
    const shown = keys.slice(0, 4).join(", ");
    return keys.length > 4 ? "{ " + shown + ", +" + (keys.length - 4) + " }" : "{ " + shown + " }";
  }

  function safeJsonStringify(val) {
    const seen = new WeakSet();
    try {
      return JSON.stringify(
        val,
        (_k, v) => {
          if (v && typeof v === "object") {
            if (seen.has(v)) return "[circular]";
            seen.add(v);
          }
          return v;
        },
        2,
      );
    } catch {
      return String(val);
    }
  }

  function makeCopyBtn(getText, label) {
    const btn = mk("button", "jv-copy", "Copy");
    btn.type = "button";
    btn.setAttribute("aria-label", "Copy " + (label || "value"));
    btn.addEventListener("click", (ev) => {
      if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
      copyPlainText(getText(), label);
    });
    return btn;
  }

  function renderStringValue(row, line, str, depth, ancestors) {
    const jsonCheck = inspectJsonInString(str);
    if (jsonCheck && jsonCheck.kind === "json") {
      let mode = "json";
      const modeBar = mk("span", "jv-mode-bar");
      const contentBox = mk("div", "jv-children");
      const pills = {};
      const renderMode = () => {
        contentBox.replaceChildren();
        for (const [mName, pBtn] of Object.entries(pills)) {
          pBtn.classList.toggle("active", mName === mode);
          pBtn.setAttribute("aria-pressed", mName === mode ? "true" : "false");
        }
        if (mode === "json") {
          contentBox.appendChild(renderJsonNode(null, jsonCheck.value, depth + 1, ancestors, true));
        } else if (mode === "text") {
          contentBox.appendChild(mk("span", "jv-val jv-val-str", str));
        } else {
          contentBox.appendChild(mk("span", "jv-val jv-val-str", JSON.stringify(str)));
        }
      };
      for (const mName of ["json", "text", "escaped"]) {
        const pBtn = mk("button", "jv-pill" + (mName === mode ? " active" : ""), mName);
        pBtn.type = "button";
        pBtn.addEventListener("click", () => {
          mode = mName;
          renderMode();
        });
        pills[mName] = pBtn;
        modeBar.appendChild(pBtn);
      }
      line.appendChild(modeBar);
      line.appendChild(makeCopyBtn(() => str, "string"));
      row.appendChild(line);
      renderMode();
      row.appendChild(contentBox);
      return;
    }

    if (jsonCheck && jsonCheck.kind === "unsafe_int") {
      line.appendChild(mk("span", "jv-val jv-val-str", str));
      line.appendChild(mk("span", "jv-note", "64-bit int"));
      line.appendChild(makeCopyBtn(() => str, "string"));
      row.appendChild(line);
      return;
    }

    if (hasMarkdownCues(str)) {
      let mode = "text";
      const modeBar = mk("span", "jv-mode-bar");
      const contentBox = mk("div", "jv-children");
      const pills = {};
      const renderMode = () => {
        contentBox.replaceChildren();
        for (const [mName, pBtn] of Object.entries(pills)) {
          pBtn.classList.toggle("active", mName === mode);
          pBtn.setAttribute("aria-pressed", mName === mode ? "true" : "false");
        }
        if (mode === "markdown") {
          contentBox.appendChild(renderMarkdownDom(str));
        } else if (mode === "escaped") {
          contentBox.appendChild(mk("span", "jv-val jv-val-str", JSON.stringify(str)));
        } else {
          contentBox.appendChild(mk("span", "jv-val jv-val-str", str));
        }
      };
      for (const mName of ["text", "markdown", "escaped"]) {
        const pBtn = mk("button", "jv-pill" + (mName === mode ? " active" : ""), mName);
        pBtn.type = "button";
        pBtn.addEventListener("click", () => {
          mode = mName;
          renderMode();
        });
        pills[mName] = pBtn;
        modeBar.appendChild(pBtn);
      }
      line.appendChild(modeBar);
      line.appendChild(makeCopyBtn(() => str, "string"));
      row.appendChild(line);
      renderMode();
      row.appendChild(contentBox);
      return;
    }

    const trunc = middleTruncateToken(str);
    if (trunc) {
      let expanded = false;
      const valEl = mk("span", "jv-val jv-val-str", trunc);
      valEl.title = str;
      const tBtn = mk("button", "jv-trunc-btn", "↗");
      tBtn.type = "button";
      tBtn.setAttribute("aria-expanded", "false");
      tBtn.addEventListener("click", () => {
        expanded = !expanded;
        valEl.textContent = expanded ? str : trunc;
        tBtn.textContent = expanded ? "↙" : "↗";
        tBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
      });
      line.appendChild(valEl);
      line.appendChild(tBtn);
      line.appendChild(makeCopyBtn(() => str, "value"));
      row.appendChild(line);
      return;
    }

    line.appendChild(mk("span", "jv-val jv-val-str", str));
    line.appendChild(makeCopyBtn(() => str, "string"));
    row.appendChild(line);
  }

  function renderJsonNode(keyName, val, depth, ancestors, startExpanded) {
    const row = mk("div", "jv-row");
    const line = mk("div", "jv-line");
    if (keyName !== null && keyName !== undefined) {
      line.appendChild(mk("span", "jv-key", String(keyName) + ":"));
    }

    if (val === null || val === undefined) {
      line.appendChild(mk("span", "jv-val jv-val-null", val === null ? "null" : "undefined"));
      line.appendChild(makeCopyBtn(() => (val === null ? "null" : "undefined"), keyName || "value"));
      row.appendChild(line);
      return row;
    }
    if (typeof val === "boolean") {
      line.appendChild(mk("span", "jv-val jv-val-bool", String(val)));
      line.appendChild(makeCopyBtn(() => String(val), keyName || "value"));
      row.appendChild(line);
      return row;
    }
    if (typeof val === "number") {
      line.appendChild(mk("span", "jv-val jv-val-num", String(val)));
      line.appendChild(makeCopyBtn(() => String(val), keyName || "value"));
      row.appendChild(line);
      return row;
    }
    if (typeof val === "string") {
      renderStringValue(row, line, val, depth, ancestors);
      return row;
    }

    if (depth >= JV_MAX_DEPTH) {
      line.appendChild(mk("span", "jv-val jv-val-null", "[max depth]"));
      row.appendChild(line);
      return row;
    }
    if (ancestors.has(val)) {
      line.appendChild(mk("span", "jv-val jv-val-null", "[circular]"));
      row.appendChild(line);
      return row;
    }

    const compact = !startExpanded ? compactContainerPreview(val) : null;
    if (compact !== null) {
      line.appendChild(mk("span", "jv-val", compact));
      line.appendChild(makeCopyBtn(() => safeJsonStringify(val), keyName || "json"));
      row.appendChild(line);
      return row;
    }

    const isArr = Array.isArray(val);
    const labelSummary = isArr ? "[" + val.length + " items]" : summarizeObjectKeys(val);
    let expanded = Boolean(startExpanded);
    let populated = false;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(val);

    const childrenBox = mk("div", expanded ? "jv-children" : "jv-children hidden");
    const populateChildren = () => {
      if (populated) return;
      populated = true;
      if (isArr) {
        let shown = 0;
        const appendPage = () => {
          const end = Math.min(val.length, shown + JV_ARRAY_PAGE);
          for (let idx = shown; idx < end; idx++) {
            childrenBox.appendChild(renderJsonNode("[" + idx + "]", val[idx], depth + 1, nextAncestors, false));
          }
          shown = end;
          const remaining = val.length - shown;
          if (remaining > 0) {
            const moreBtn = mk("button", "jv-more-btn", "Show " + Math.min(JV_ARRAY_PAGE, remaining) + " more (" + remaining + " remaining)");
            moreBtn.type = "button";
            moreBtn.addEventListener("click", () => {
              moreBtn.classList.add("hidden");
              appendPage();
            });
            childrenBox.appendChild(moreBtn);
          }
        };
        appendPage();
      } else {
        for (const [k, v] of Object.entries(val)) {
          childrenBox.appendChild(renderJsonNode(k, v, depth + 1, nextAncestors, false));
        }
      }
    };

    const branchBtn = mk("button", "jv-branch-btn", (expanded ? "▾ " : "▸ ") + labelSummary);
    branchBtn.type = "button";
    branchBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
    branchBtn.addEventListener("click", () => {
      expanded = !expanded;
      if (expanded) populateChildren();
      childrenBox.classList.toggle("hidden", !expanded);
      branchBtn.textContent = (expanded ? "▾ " : "▸ ") + labelSummary;
      branchBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
    });

    line.appendChild(branchBtn);
    line.appendChild(makeCopyBtn(() => safeJsonStringify(val), keyName || "json"));
    row.appendChild(line);
    if (expanded) populateChildren();
    row.appendChild(childrenBox);
    return row;
  }

  function renderHandoffSummary(data) {
    const box = mk("div", "handoff-summary");
    const metaRow = mk("div", "hs-meta");
    if (data.status) metaRow.appendChild(mk("span", "meta-chip", "status=" + data.status));
    if (data.task && data.task.id) metaRow.appendChild(mk("span", "meta-chip", "task=" + data.task.id));
    if (data.branch) metaRow.appendChild(mk("span", "meta-chip", "branch=" + data.branch));
    if (data.commit) metaRow.appendChild(mk("span", "meta-chip", "commit=" + String(data.commit).slice(0, 12)));
    if (metaRow.childNodes.length > 0) box.appendChild(metaRow);
    const headline = data.summary || (data.task && data.task.title) || data.comment || "";
    if (headline) box.appendChild(mk("p", "md-p", String(headline)));

    if (Array.isArray(data.facts) && data.facts.length > 0) {
      box.appendChild(mk("div", "jv-key", "Facts (" + data.facts.length + "):"));
      const ul = mk("ul", "hs-list");
      for (const f of data.facts) {
        const isObj = f && typeof f === "object";
        const text = isObj
          ? f.key !== undefined && f.value !== undefined
            ? String(f.key) + "=" + String(f.value)
            : String(f.statement || f.text || f.fact || safeJsonStringify(f))
          : String(f);
        const retired = Boolean(
          isObj && (f.status === "retired" || f.status === "superseded" || f.status === "refuted" || f.retired === true),
        );
        const tag = isObj && retired && typeof f.status === "string" ? "[" + f.status + "] " : retired ? "[retired] " : "";
        ul.appendChild(mk("li", retired ? "fact-retired" : "", tag + text));
      }
      box.appendChild(ul);
    }
    if (Array.isArray(data.files) && data.files.length > 0) {
      box.appendChild(mk("div", "jv-key", "Files (" + data.files.length + "):"));
      const ul = mk("ul", "hs-list");
      for (const file of data.files) {
        const s = typeof file === "string" ? file : (file && file.path ? String(file.path) : safeJsonStringify(file));
        const li = mk("li", "mono");
        const tr = middleTruncateToken(s);
        li.textContent = tr || s;
        li.title = s;
        ul.appendChild(li);
      }
      box.appendChild(ul);
    }
    if (Array.isArray(data.checks) && data.checks.length > 0) {
      box.appendChild(mk("div", "jv-key", "Checks (" + data.checks.length + "):"));
      const ul = mk("ul", "hs-list");
      for (const c of data.checks) {
        const label =
          c && typeof c === "object" ? (c.name || c.cmd || "check") + ": " + (c.outcome || c.status || "?") : String(c);
        ul.appendChild(mk("li", "mono", label));
      }
      box.appendChild(ul);
    }
    const nextActions = Array.isArray(data.next_actions)
      ? data.next_actions
      : data.task && data.task.next_action
        ? [data.task.next_action]
        : [];
    if (nextActions.length > 0) {
      box.appendChild(mk("div", "jv-key", "Next actions:"));
      const ul = mk("ul", "hs-list");
      for (const a of nextActions) ul.appendChild(mk("li", "", String(a)));
      box.appendChild(ul);
    }
    if (Array.isArray(data.blockers) && data.blockers.length > 0) {
      box.appendChild(mk("div", "jv-key", "Blockers:"));
      const ul = mk("ul", "hs-list");
      for (const b of data.blockers) {
        const txt = b && typeof b === "object" ? String(b.summary || b.description || safeJsonStringify(b)) : String(b);
        ul.appendChild(mk("li", "", txt));
      }
      box.appendChild(ul);
    }
    return box;
  }

  function renderOffloadResultSummary(data) {
    const box = mk("div", "offload-summary");
    const metaRow = mk("div", "hs-meta");
    if (data.exit_code !== undefined && data.exit_code !== null) metaRow.appendChild(mk("span", "meta-chip", "exit=" + data.exit_code));
    if (data.host) metaRow.appendChild(mk("span", "meta-chip", "host=" + data.host));
    if (data.slot !== undefined) metaRow.appendChild(mk("span", "meta-chip", "slot=" + data.slot));
    if (typeof data.duration_ms === "number") metaRow.appendChild(mk("span", "meta-chip", data.duration_ms + "ms"));
    if (data.timed_out) metaRow.appendChild(mk("span", "meta-chip", "timed_out"));
    if (data.cancelled) metaRow.appendChild(mk("span", "meta-chip", "cancelled"));
    if (data.result_branch) metaRow.appendChild(mk("span", "meta-chip", "branch=" + data.result_branch));
    if (data.result_commit) metaRow.appendChild(mk("span", "meta-chip", "commit=" + String(data.result_commit).slice(0, 12)));
    box.appendChild(metaRow);
    if (data.stdout_tail) {
      box.appendChild(mk("div", "jv-key", "stdout:"));
      box.appendChild(mk("pre", "hs-pre", String(data.stdout_tail)));
    }
    if (data.stderr_tail) {
      box.appendChild(mk("div", "jv-key", "stderr:"));
      box.appendChild(mk("pre", "hs-pre", String(data.stderr_tail)));
    }
    return box;
  }

  function describeStructuredDataHeader(data) {
    if (data.schema === "handoff/v1") {
      const parts = [];
      if (data.status) parts.push(String(data.status));
      if (Array.isArray(data.facts)) parts.push(data.facts.length + " facts");
      if (Array.isArray(data.files)) parts.push(data.files.length + " files");
      if (Array.isArray(data.checks) && data.checks.length > 0) {
        const pass = data.checks.filter((c) => c && (c.outcome === "pass" || c.status === "pass")).length;
        const fail = data.checks.filter((c) => c && (c.outcome === "fail" || c.status === "fail")).length;
        parts.push(pass + " pass" + (fail > 0 ? " / " + fail + " fail" : ""));
      }
      return { tag: "handoff/v1", preview: parts.join(" · ") || summarizeObjectKeys(data), semantic: "handoff" };
    }
    if (data.schema === "offload-result/v1") {
      const parts = [];
      if (data.exit_code !== undefined && data.exit_code !== null) parts.push("exit " + data.exit_code);
      if (data.host) parts.push(String(data.host));
      if (typeof data.duration_ms === "number") parts.push(data.duration_ms + "ms");
      if (data.timed_out) parts.push("timed_out");
      if (data.cancelled) parts.push("cancelled");
      return { tag: "offload-result", preview: parts.join(" · ") || summarizeObjectKeys(data), semantic: "offload" };
    }
    return { tag: typeof data.schema === "string" ? data.schema : "data", preview: summarizeObjectKeys(data), semantic: null };
  }

  function renderDataBlock(m) {
    const rawData =
      m && m.meta && m.meta.data && typeof m.meta.data === "object" && !Array.isArray(m.meta.data)
        ? m.meta.data
        : m && m.meta && m.meta.offload_result && typeof m.meta.offload_result === "object" && !Array.isArray(m.meta.offload_result)
          ? m.meta.offload_result
          : null;
    if (!rawData || Object.keys(rawData).length === 0) return null;

    const hasProse = String((m && m.text) || "").trim().length > 0;
    const defaultOpen = !hasProse;
    const msgKey = m && m.id !== undefined ? m.id : null;
    let isOpen = msgKey !== null && state.expandedDataIds.has(msgKey) ? state.expandedDataIds.get(msgKey) : defaultOpen;

    const info = describeStructuredDataHeader(rawData);
    const block = mk("div", "data-block");
    const head = mk("div", "data-head");
    const toggle = mk("button", "data-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", isOpen ? "true" : "false");
    const chev = mk("span", "data-chev", isOpen ? "▾" : "▸");
    toggle.appendChild(chev);
    toggle.appendChild(mk("span", "data-tag", info.tag));
    toggle.appendChild(mk("span", "data-preview", info.preview));
    head.appendChild(toggle);
    head.appendChild(makeCopyBtn(() => safeJsonStringify(rawData), info.tag));
    block.appendChild(head);

    const body = mk("div", isOpen ? "data-body" : "data-body hidden");
    let bodyRendered = false;
    const renderBody = () => {
      body.replaceChildren();
      bodyRendered = true;
      if (info.semantic) {
        let viewMode = (msgKey !== null && state.dataViewModes.get(msgKey)) || "summary";
        const bar = mk("div", "data-mode-bar");
        const inner = mk("div", "");
        const btns = {};
        const paint = () => {
          inner.replaceChildren();
          for (const [k, b] of Object.entries(btns)) {
            b.classList.toggle("active", k === viewMode);
            b.setAttribute("aria-pressed", k === viewMode ? "true" : "false");
          }
          if (viewMode === "summary") {
            inner.appendChild(info.semantic === "handoff" ? renderHandoffSummary(rawData) : renderOffloadResultSummary(rawData));
          } else {
            const tree = mk("div", "jv-tree");
            const anc = new Set([rawData]);
            for (const [k, v] of Object.entries(rawData)) {
              tree.appendChild(renderJsonNode(k, v, 0, anc, false));
            }
            inner.appendChild(tree);
          }
        };
        for (const [k, lbl] of [["summary", "Summary"], ["json", "JSON"]]) {
          const b = mk("button", "jv-pill" + (k === viewMode ? " active" : ""), lbl);
          b.type = "button";
          b.addEventListener("click", () => {
            viewMode = k;
            if (msgKey !== null) state.dataViewModes.set(msgKey, k);
            paint();
          });
          btns[k] = b;
          bar.appendChild(b);
        }
        body.appendChild(bar);
        paint();
        body.appendChild(inner);
      } else {
        const tree = mk("div", "jv-tree");
        const anc = new Set([rawData]);
        for (const [k, v] of Object.entries(rawData)) {
          tree.appendChild(renderJsonNode(k, v, 0, anc, false));
        }
        body.appendChild(tree);
      }
    };

    toggle.addEventListener("click", () => {
      isOpen = !isOpen;
      if (msgKey !== null) state.expandedDataIds.set(msgKey, isOpen);
      if (isOpen && !bodyRendered) renderBody();
      body.classList.toggle("hidden", !isOpen);
      chev.textContent = isOpen ? "▾" : "▸";
      toggle.setAttribute("aria-expanded", isOpen ? "true" : "false");
    });

    if (isOpen) renderBody();
    block.appendChild(body);
    return block;
  }

  function renderMessageRow(m, reactionsMap, showThreadBtn) {
    const row = mk("article", "act-row");
    const head = mk("div", "act-head");
    const left = mk("span", "act-head-left");
    left.appendChild(mk("span", "act-who", shortSessionName(m.from_name)));
    const dest = m.to_id ? resolvePeerName(m.to_id) : (m.channel ? "#" + m.channel : "all");
    left.appendChild(mk("span", "act-arrow", "→"));
    left.appendChild(mk("span", "act-dest", dest));
    left.appendChild(mk("span", "act-kind" + (m.kind === "ask" ? " act-kind-ask" : m.kind === "steer" ? " act-kind-steer" : ""), m.kind));
    left.appendChild(mk("span", "act-id", "#" + m.id));
    if (m.meta && m.meta.security && m.meta.security.injection_flagged) {
      left.appendChild(mk("span", "meta-chip act-warn-chip", "injection warning"));
    }
    head.appendChild(left);
    const timeEl = mk("span", "act-time", formatRelativeTime(m.ts));
    timeEl.title = formatTs(m.ts);
    head.appendChild(timeEl);
    row.appendChild(head);

    const textStr = String(m.text || "");
    const hasText = textStr.trim().length > 0;
    const parsedHuman = parseHumanMessage(m);
    const showingRaw = state.rawMsgIds.has(m.id);
    if (parsedHuman && !showingRaw) {
      const hHead = mk("div", "human-msg-head");
      hHead.appendChild(mk("span", "human-msg-badge", parsedHuman.badge));
      hHead.appendChild(mk("span", "human-msg-title", parsedHuman.title));
      row.appendChild(hHead);
      if (parsedHuman.summary) {
        row.appendChild(mk("p", "human-msg-summary", parsedHuman.summary));
      }
    } else if (hasText) {
      const isLong = textStr.length > 240 || textStr.split("\n").length > 4;
      const isExpanded = state.expandedMsgIds.has(m.id);
      const body = mk("p", isLong && !isExpanded ? "act-text clamped" : "act-text", textStr);
      row.appendChild(body);
      if (isLong) {
        const toggle = mk("button", "expand-btn", isExpanded ? "Show less" : "Show more");
        toggle.type = "button";
        toggle.addEventListener("click", () => {
          if (state.expandedMsgIds.has(m.id)) {
            state.expandedMsgIds.delete(m.id);
            body.classList.add("clamped");
            toggle.textContent = "Show more";
          } else {
            state.expandedMsgIds.add(m.id);
            body.classList.remove("clamped");
            toggle.textContent = "Show less";
          }
        });
        row.appendChild(toggle);
      }
    }

    const dataBlock = renderDataBlock(m);
    if (dataBlock) row.appendChild(dataBlock);

    const attachments = m.meta && Array.isArray(m.meta.attachments) ? m.meta.attachments : [];
    for (let idx = 0; idx < attachments.length; idx++) {
      const att = attachments[idx];
      const url = "/api/attachment/" + encodeURIComponent(String(m.id)) + "/" + idx;
      const link = mk("a", "attach-link", "[attachment #" + idx + "] " + att.name + " (" + att.size + " B, " + att.mime + ")");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      row.appendChild(link);
      if (/^image\/(png|jpeg|webp|gif)$/i.test(att.mime || "")) {
        const img = mk("img", "attach-preview");
        img.src = url;
        img.alt = att.name || "attachment";
        row.appendChild(img);
      }
    }

    const foot = mk("div", "act-foot");
    if (m.channel && m.to_id) foot.appendChild(mk("span", "meta-chip", "#" + m.channel));
    if (m.reply_to) {
      const repBtn = mk("button", "text-action", "reply #" + m.reply_to);
      repBtn.type = "button";
      repBtn.addEventListener("click", () => void openThread(m.reply_to));
      foot.appendChild(repBtn);
    }
    if (m.labels) {
      for (const [k, v] of Object.entries(m.labels)) {
        foot.appendChild(mk("span", "meta-chip", k + "=" + v));
      }
    }
    const rx = reactionsMap && reactionsMap[String(m.id)];
    if (Array.isArray(rx) && rx.length > 0) {
      const counts = new Map();
      for (const r of rx) counts.set(r.reaction, (counts.get(r.reaction) || 0) + 1);
      for (const [sym, n] of counts.entries()) {
        foot.appendChild(mk("span", "meta-chip", sym + " " + n));
      }
    }
    if (state.supervisor) {
      const ackBtn = mk("button", "text-action", "ack");
      ackBtn.type = "button";
      ackBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/react", { messageId: m.id, reaction: "ack" });
          await loadSnapshot();
        } catch (e) {
          showToast(e instanceof Error ? e.message : String(e), true);
        }
      });
      foot.appendChild(ackBtn);

      const isPinned = Boolean(m.labels && m.labels.pin && String(m.labels.pin).toLowerCase() !== "false");
      const pinBtn = mk("button", "text-action", isPinned ? "unpin" : "pin");
      pinBtn.type = "button";
      pinBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/messages/" + m.id + "/pin", { pin: isPinned ? false : true });
          showToast(isPinned ? "Unpinned #" + m.id : "Pinned #" + m.id);
          await loadSnapshot();
        } catch (e) {
          showToast(e instanceof Error ? e.message : String(e), true);
        }
      });
      foot.appendChild(pinBtn);
    }
    if (parsedHuman) {
      const rawBtn = mk("button", "text-action", showingRaw ? "Clean" : "Raw");
      rawBtn.type = "button";
      rawBtn.addEventListener("click", () => {
        if (state.rawMsgIds.has(m.id)) state.rawMsgIds.delete(m.id);
        else state.rawMsgIds.add(m.id);
        if (state.snapshot) {
          renderMessages(state.snapshot.messages, state.snapshot.reactions || {});
          if (state.view === "detail") renderDetail(state.snapshot);
        }
        if (state.openThreadId !== null && state.threadLastData) {
          renderThreadDrawer(state.threadLastData, new Set());
        }
      });
      foot.appendChild(rawBtn);
    }
    if (showThreadBtn) {
      const rootId = m.thread_id || m.id;
      const btn = mk("button", "btn-link", "View thread #" + rootId);
      btn.type = "button";
      btn.addEventListener("click", () => void openThread(rootId));
      foot.appendChild(btn);
    }
    if (foot.childNodes.length > 0) row.appendChild(foot);
    return row;
  }

  function renderDetail(data) {
    const sess = findSelectedSession();
    if (!sess) {
      el("detail-title").textContent = "Session not found";
      el("detail-meta").replaceChildren();
      return;
    }
    const latestMsgBySession = buildLatestMsgMap(data.messages);
    el("detail-title").textContent = resolveSessionHeadline(sess, latestMsgBySession);
    const meta = el("detail-meta");
    meta.replaceChildren();
    const stWrap = mk("span", "state-inline state-" + (sess.status || "idle"));
    stWrap.appendChild(mk("span", sess.status === "working" ? "dot dot-accent" : "dot dot-idle"));
    stWrap.appendChild(mk("span", "", sess.status || "idle"));
    meta.appendChild(stWrap);
    if (sess.cwd) {
      meta.appendChild(mk("span", "sep", "·"));
      meta.appendChild(mk("span", "mono", shortenCwd(sess.cwd)));
    }
    meta.appendChild(mk("span", "sep", "·"));
    meta.appendChild(mk("span", "tabular", "seen " + formatAge(sess.age_seconds) + " ago"));

    const allTasks = data.tasks || [];
    const sessChans = new Set(Array.isArray(sess.channels) ? sess.channels : []);
    const relatedTasks = allTasks.filter((t) =>
      t.claimed_by_id === sess.id || t.created_by_id === sess.id || (t.channel && sessChans.has(t.channel)),
    );
    const heldTask = relatedTasks.find((t) => (t.effective_state || t.status) === "waiting_human");

    const gateBox = el("detail-gate");
    gateBox.replaceChildren();
    if (heldTask) {
      gateBox.classList.remove("hidden");
      gateBox.appendChild(buildApprovalCard(heldTask, null));
    } else {
      gateBox.classList.add("hidden");
    }

    const relatedMessages = (data.messages || []).filter((m) =>
      m.from_id === sess.id || m.to_id === sess.id || (m.channel && sessChans.has(m.channel)),
    );
    const attCount = renderAttachmentTiles(el("detail-attachments"), relatedMessages);
    el("detail-attachments-sec").classList.toggle("hidden", attCount === 0);
    if (attCount > 0) {
      el("detail-attachments-title").textContent = "Attachments (" + attCount + ")";
      el("detail-attachments-meta").textContent = "/api/attachment";
    }

    const taskSec = el("detail-tasks-sec");
    const taskList = el("detail-tasks-list");
    taskList.replaceChildren();
    if (relatedTasks.length > 0) {
      taskSec.classList.remove("hidden");
      el("detail-tasks-title").textContent = "Tasks (" + relatedTasks.length + ")";
      el("detail-tasks-meta").textContent = "bus.tasks";
      for (const t of relatedTasks.slice(0, 12)) {
        taskList.appendChild(renderTaskRow(t));
      }
    } else {
      taskSec.classList.add("hidden");
    }

    const msgList = el("detail-messages");
    msgList.replaceChildren();
    if (relatedMessages.length === 0) {
      msgList.appendChild(mk("div", "empty-note", "No messages for this session yet."));
    } else {
      for (const m of relatedMessages.slice(0, 25)) {
        msgList.appendChild(renderMessageRow(m, data.reactions || {}, true));
      }
    }

    const evList = el("detail-events");
    evList.replaceChildren();
    const events = (data.events || []).filter((e) =>
      !e.actor_id || e.actor_id === sess.id || (e.channel && sessChans.has(e.channel)),
    ).slice(0, 25);
    if (events.length === 0) {
      evList.appendChild(mk("li", "empty-note", "No events recorded yet."));
    } else {
      for (const ev of events) {
        const li = mk("li", "event-row");
        li.appendChild(mk("span", "ev-seq", "#" + ev.seq));
        const typeCls = ev.type.includes("held") ? "ev-type ev-type-warn"
          : ev.type.includes("completed") || ev.type.includes("claimed") ? "ev-type ev-type-ok"
          : "ev-type ev-type-accent";
        li.appendChild(mk("span", typeCls, ev.type));
        const desc = (ev.actor_name ? ev.actor_name + " · " : "") + (ev.payload && ev.payload.title ? ev.payload.title : ev.entity_id);
        li.appendChild(mk("span", "ev-desc", desc));
        li.appendChild(mk("span", "ev-ts", formatTimeOnly(ev.ts)));
        evList.appendChild(li);
      }
    }
    el("detail-tab-thread").textContent = "Messages (" + relatedMessages.length + ")";
    el("detail-tab-events").textContent = "Events (" + events.length + ")";
    el("detail-seq").textContent = "seq #" + (data.latest_event_seq || 0);
    renderTranscriptPane(sess, relatedMessages.length);
    renderDetailSubtab();
  }

  async function loadTranscript(sessionId, opts) {
    if (!sessionId) return;
    if (!state.transcriptsEnabled) {
      state.transcriptBySession.set(sessionId, { available: false, harness: null, reason: "disabled", turns: [] });
      if (state.view === "detail" && state.selectedSessionId === sessionId) {
        const sess = findSelectedSession();
        if (sess) renderTranscriptPane(sess, countSessionMessages(sess));
      }
      return;
    }
    const limit = (opts && opts.limit) || state.transcriptLimits.get(sessionId) || 24;
    state.transcriptLimits.set(sessionId, limit);
    const reqSeq = (state.transcriptReqSeqBySession.get(sessionId) || 0) + 1;
    state.transcriptReqSeqBySession.set(sessionId, reqSeq);
    state.transcriptLoadingId = sessionId;
    if (state.view === "detail" && state.selectedSessionId === sessionId) {
      const sess = findSelectedSession();
      if (sess) renderTranscriptPane(sess, countSessionMessages(sess));
    }
    try {
      const res = await fetch(
        "/api/sessions/" + encodeURIComponent(sessionId) + "/transcript?limit=" + encodeURIComponent(String(limit)) + "&order=asc",
      );
      if (state.transcriptReqSeqBySession.get(sessionId) !== reqSeq) return;
      if (res.status === 401) {
        state.authRequired = true;
        showAuthGate();
        return;
      }
      if (res.status === 403) {
        state.transcriptsEnabled = false;
        state.transcriptBySession.set(sessionId, { available: false, harness: null, reason: "disabled", turns: [] });
      } else if (!res.ok) {
        state.transcriptBySession.set(sessionId, { available: false, harness: null, reason: "not_found", turns: [] });
      } else {
        const data = await res.json();
        if (state.transcriptReqSeqBySession.get(sessionId) !== reqSeq) return;
        state.transcriptBySession.set(sessionId, data);
      }
    } catch {
      if (state.transcriptReqSeqBySession.get(sessionId) !== reqSeq) return;
      state.transcriptBySession.set(sessionId, { available: false, harness: null, reason: "not_found", turns: [] });
    } finally {
      if (state.transcriptReqSeqBySession.get(sessionId) === reqSeq && state.transcriptLoadingId === sessionId) {
        state.transcriptLoadingId = null;
      }
      if (
        state.transcriptReqSeqBySession.get(sessionId) === reqSeq &&
        state.view === "detail" &&
        state.selectedSessionId === sessionId &&
        state.snapshot
      ) {
        const sess = findSelectedSession();
        if (sess) {
          const msgCount = countSessionMessages(sess);
          const tr = state.transcriptBySession.get(sessionId);
          if (!state.detailUserPickedTab && msgCount === 0 && tr && tr.available && tr.turns && tr.turns.length > 0) {
            state.detailSubtab = "transcript";
          }
          renderTranscriptPane(sess, msgCount);
          renderDetailSubtab();
        }
      }
    }
  }

  function countSessionMessages(sess) {
    if (!state.snapshot || !sess) return 0;
    const sessChans = new Set(Array.isArray(sess.channels) ? sess.channels : []);
    return (state.snapshot.messages || []).filter((m) =>
      m.from_id === sess.id || m.to_id === sess.id || (m.channel && sessChans.has(m.channel)),
    ).length;
  }

  function renderTranscriptPane(sess, msgCount) {
    const tabBtn = el("detail-tab-transcript");
    const box = el("detail-transcript");
    if (!box || !tabBtn) return;
    box.replaceChildren();
    if (!state.transcriptsEnabled) {
      tabBtn.textContent = "Transcript";
      box.appendChild(
        mk("div", "empty-note", "Local chat logs are off in read-only mode. Start with --supervisor or --transcripts to read local harness logs."),
      );
      return;
    }
    const cached = state.transcriptBySession.get(sess.id);
    if (!cached) {
      tabBtn.textContent = "Transcript";
      box.appendChild(mk("div", "empty-note", state.transcriptLoadingId === sess.id ? "Loading local transcript…" : "Click Transcript to load local conversation."));
      return;
    }
    const turns = Array.isArray(cached.turns) ? cached.turns : [];
    tabBtn.textContent = cached.available ? "Transcript (" + turns.length + ")" : "Transcript";
    if (!cached.available) {
      const msg = cached.reason === "disabled"
        ? "Local chat logs are off in read-only mode. Start with --supervisor or --transcripts to read local harness logs."
        : cached.reason === "remote_host"
          ? "Transcript lives on " + (cached.host || sess.host || "remote host") + " (local host reads only)."
          : "No local harness transcript found for this session.";
      box.appendChild(mk("div", "empty-note", msg));
      return;
    }
    if (!state.detailUserPickedTab && msgCount === 0 && turns.length > 0) {
      state.detailSubtab = "transcript";
    }

    const toolbar = mk("div", "transcript-toolbar");
    toolbar.appendChild(
      mk("span", "transcript-toolbar-left", "Local " + (cached.harness || "harness") + " transcript · " + turns.length + (turns.length === 1 ? " turn" : " turns") + " · oldest → newest"),
    );
    const actions = mk("div", "transcript-toolbar-actions");

    const toolsToggle = mk("button", "jv-pill" + (state.transcriptShowTools ? " active" : ""), state.transcriptShowTools ? "Tools: on" : "Tools: off");
    toolsToggle.type = "button";
    toolsToggle.setAttribute("aria-pressed", String(state.transcriptShowTools));
    toolsToggle.addEventListener("click", () => {
      state.transcriptShowTools = !state.transcriptShowTools;
      renderTranscriptPane(sess, msgCount);
    });
    actions.appendChild(toolsToggle);

    const curLimit = state.transcriptLimits.get(sess.id) || 24;
    if (cached.has_more && curLimit < 120) {
      const olderBtn = mk("button", "jv-pill", "Load older");
      olderBtn.type = "button";
      olderBtn.addEventListener("click", () => {
        const nextLimit = curLimit < 60 ? 60 : 120;
        void loadTranscript(sess.id, { limit: nextLimit });
      });
      actions.appendChild(olderBtn);
    }

    const refreshBtn = mk("button", "jv-pill", "Refresh");
    refreshBtn.type = "button";
    refreshBtn.addEventListener("click", () => void loadTranscript(sess.id, { limit: curLimit }));
    actions.appendChild(refreshBtn);

    toolbar.appendChild(actions);
    box.appendChild(toolbar);

    if (turns.length === 0) {
      box.appendChild(mk("div", "empty-note", "Transcript file is empty."));
      return;
    }

    // Ensure chronological oldest -> newest even if server returned desc
    const ordered = cached.order === "desc" ? [...turns].reverse() : turns;
    const stream = mk("div", "chat-stream");
    for (let idx = 0; idx < ordered.length; idx++) {
      const t = ordered[idx];
      const isUser = t.role === "user";
      const row = mk("article", "chat-row " + (isUser ? "chat-row-user" : "chat-row-assistant"));
      const bubbleCls = "chat-bubble " + (isUser ? "chat-user" : "chat-assistant") + (t.is_error ? " chat-error" : "");
      const bubble = mk("div", bubbleCls);

      const head = mk("div", "chat-head");
      head.appendChild(mk("span", isUser ? "act-role-user" : "act-role-assistant", isUser ? "You" : "Assistant"));
      if (t.ts) {
        const timeEl = mk("span", "act-time", formatRelativeTime(t.ts));
        timeEl.title = formatTs(t.ts);
        head.appendChild(timeEl);
      }
      bubble.appendChild(head);

      const toolCalls = Array.isArray(t.tool_calls) && t.tool_calls.length > 0
        ? t.tool_calls
        : (Array.isArray(t.tools) ? t.tools.map((name) => ({ name, label: name })) : []);

      const revIdx = ordered.length - 1 - idx;
      const turnStableKey = sess.id + ":" + revIdx + ":" + (t.ts || "");

      if (state.transcriptShowTools && toolCalls.length > 0) {
        const pills = mk("div", "tool-pills");
        const expandedDetails = [];
        for (let ti = 0; ti < toolCalls.length; ti++) {
          const tc = toolCalls[ti];
          const suffix = tc.status === "ok" ? " ✓" : tc.status === "error" ? " ✕" : "";
          const pillCls = tc.status === "ok" ? "tool-pill tool-pill-ok" : tc.status === "error" ? "tool-pill tool-pill-err" : "tool-pill";
          const tKey = turnStableKey + ":" + ti;
          if (tc.detail) {
            const pillBtn = mk("button", pillCls, tc.label + suffix);
            pillBtn.type = "button";
            pillBtn.title = tc.detail;
            pillBtn.addEventListener("click", () => {
              if (state.expandedToolKeys.has(tKey)) state.expandedToolKeys.delete(tKey);
              else state.expandedToolKeys.add(tKey);
              renderTranscriptPane(sess, msgCount);
            });
            pills.appendChild(pillBtn);
            if (state.expandedToolKeys.has(tKey)) {
              expandedDetails.push(mk("div", "tool-detail-box", tc.name + ": " + tc.detail));
            }
          } else {
            pills.appendChild(mk("span", pillCls, tc.label + suffix));
          }
        }
        bubble.appendChild(pills);
        for (const det of expandedDetails) bubble.appendChild(det);
      }

      const textStr = String(t.text || "");
      if (textStr) {
        const key = "tr:" + turnStableKey;
        const isLong = textStr.length > 500 || textStr.split("\n").length > 9;
        const isExpanded = state.expandedMsgIds.has(key);
        const body = mk("p", isLong && !isExpanded ? "chat-body clamped" : "chat-body", textStr);
        bubble.appendChild(body);
        if (isLong) {
          const toggle = mk("button", "expand-btn", isExpanded ? "Show less" : "Show more");
          toggle.type = "button";
          toggle.addEventListener("click", () => {
            if (state.expandedMsgIds.has(key)) {
              state.expandedMsgIds.delete(key);
              body.classList.add("clamped");
              toggle.textContent = "Show more";
            } else {
              state.expandedMsgIds.add(key);
              body.classList.remove("clamped");
              toggle.textContent = "Show less";
            }
          });
          bubble.appendChild(toggle);
        }
      }
      row.appendChild(bubble);
      stream.appendChild(row);
    }
    box.appendChild(stream);
  }

  function renderDetailSubtab() {
    const isTr = state.detailSubtab === "transcript";
    const isThread = state.detailSubtab === "thread";
    const isEv = state.detailSubtab === "events";
    if (el("detail-tab-transcript")) {
      el("detail-tab-transcript").classList.toggle("active", isTr);
      el("detail-tab-transcript").setAttribute("aria-selected", String(isTr));
    }
    el("detail-tab-thread").classList.toggle("active", isThread);
    el("detail-tab-thread").setAttribute("aria-selected", String(isThread));
    el("detail-tab-events").classList.toggle("active", isEv);
    el("detail-tab-events").setAttribute("aria-selected", String(isEv));
    if (el("detail-transcript")) el("detail-transcript").classList.toggle("hidden", !isTr);
    el("detail-messages").classList.toggle("hidden", !isThread);
    el("detail-events").classList.toggle("hidden", !isEv);
  }
  if (el("detail-tab-transcript")) {
    el("detail-tab-transcript").addEventListener("click", () => {
      state.detailUserPickedTab = true;
      state.detailSubtab = "transcript";
      renderDetailSubtab();
      if (state.selectedSessionId) void loadTranscript(state.selectedSessionId);
    });
  }
  el("detail-tab-thread").addEventListener("click", () => { state.detailUserPickedTab = true; state.detailSubtab = "thread"; renderDetailSubtab(); });
  el("detail-tab-events").addEventListener("click", () => { state.detailUserPickedTab = true; state.detailSubtab = "events"; renderDetailSubtab(); });

  function renderTasks(tasks) {
    const board = el("task-board");
    const strip = el("tasks-approval-strip");
    board.replaceChildren();
    strip.replaceChildren();
    const list = tasks || [];
    el("task-summary").textContent = list.length + " task(s)";
    el("nav-tasks-count").textContent = String(list.length);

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
    if (waitingHuman.length === 0) {
      strip.classList.add("hidden");
    } else {
      strip.classList.remove("hidden");
      const head = mk("div", "section-head");
      head.appendChild(mk("h2", "section-title section-title-warn", "Awaiting Human Approval (" + waitingHuman.length + ")"));
      strip.appendChild(head);
      for (const t of waitingHuman) {
        strip.appendChild(buildApprovalCard(t, (sid) => setView("detail", sid)));
      }
    }
    for (const b of buckets) {
      const sec = mk("section", "section task-col");
      const head = mk("div", "section-head");
      head.appendChild(mk("h2", "section-title", b.title + " (" + b.items.length + ")"));
      sec.appendChild(head);
      if (b.items.length === 0) {
        sec.appendChild(mk("div", "muted", "None"));
      } else {
        const ul = mk("ol", "task-chain");
        for (const t of b.items) ul.appendChild(renderTaskRow(t));
        sec.appendChild(ul);
      }
      board.appendChild(sec);
    }
  }

  function renderScheduled(scheduled) {
    const box = el("scheduled-list");
    box.replaceChildren();
    const list = scheduled || [];
    el("scheduled-count").textContent = String(list.length);
    if (el("scheduled-summary")) el("scheduled-summary").textContent = list.length + " pending";
    if (list.length === 0) {
      box.appendChild(mk("div", "empty-note", "No pending scheduled messages."));
      return;
    }
    for (const s of list) {
      const row = mk("div", "flat-row");
      const top = mk("div", "flat-row-top");
      top.appendChild(mk("span", "flat-row-title mono", "#" + s.id + " " + s.kind + " " + s.from_name + " -> " + s.to_ref));
      const right = mk("span", "task-right");
      right.appendChild(mk("span", "", formatTs(s.deliver_at)));
      if (state.supervisor) {
        const cancelBtn = mk("button", "ghost-btn btn-inline", "Cancel");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", async () => {
          try {
            await apiPost("/api/scheduled/" + s.id + "/cancel", {});
            showToast("Cancelled schedule #" + s.id);
            await loadSnapshot();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        right.appendChild(cancelBtn);
      }
      top.appendChild(right);
      row.appendChild(top);
      row.appendChild(mk("div", "flat-row-body", s.text));
      box.appendChild(row);
    }
  }

  function renderMessages(messages, reactionsMap) {
    const list = el("message-list");
    list.replaceChildren();
    if (!messages || messages.length === 0) {
      list.appendChild(mk("div", "empty-note", "No matching messages."));
      return;
    }
    for (const m of messages) {
      list.appendChild(renderMessageRow(m, reactionsMap, true));
    }
  }

  // ── Opt-In ThreadProjector & Folding (Slice 4) ─────────────────────────────

  const PURE_ACK_RE = /^(?:ack|acknowledged|ok|okay|thanks|thank you|got it|roger|copy|lgtm|noted|sounds good)[.!]?$/i;

  function isNoiseReplyMessage(m) {
    if (!m) return false;
    const meta = m.meta && typeof m.meta === "object" ? m.meta : {};
    const labels = m.labels && typeof m.labels === "object" ? m.labels : {};
    if (meta.offload_carrier || labels.kind === "offload_carrier" || labels.kind === "carrier") return true;
    if (meta.loop_guard && meta.loop_guard.tripped) return true;
    const hasData = Boolean(meta.data && typeof meta.data === "object" && Object.keys(meta.data).length > 0);
    const hasAtt = Array.isArray(meta.attachments) && meta.attachments.length > 0;
    if (!hasData && !hasAtt && m.kind !== "ask" && m.kind !== "steer" && PURE_ACK_RE.test(String(m.text || "").trim())) {
      return true;
    }
    return false;
  }

  function validateThreadViewModel(messages, vm) {
    if (!vm || typeof vm !== "object" || !Array.isArray(vm.sections) || vm.sections.length === 0) return false;
    const expected = new Set();
    for (const m of messages || []) expected.add(m.id);
    const seen = new Set();
    for (const sec of vm.sections) {
      if (!sec || typeof sec !== "object" || typeof sec.id !== "string" || !sec.id || !Array.isArray(sec.messageIds)) {
        return false;
      }
      for (const id of sec.messageIds) {
        if (!expected.has(id) || seen.has(id)) return false;
        seen.add(id);
      }
    }
    return seen.size === expected.size;
  }

  function safeProjectThread(input, projectors) {
    const messages = input && Array.isArray(input.messages) ? input.messages : [];
    const unreadIds = input && input.unreadIds instanceof Set ? input.unreadIds : new Set();
    const focusedId = input && input.focusedMessageId !== undefined ? input.focusedMessageId : null;
    for (const proj of projectors || []) {
      if (typeof proj !== "function") continue;
      let vm = null;
      try {
        vm = proj(input);
      } catch {
        continue;
      }
      if (!vm) continue;
      if (!validateThreadViewModel(messages, vm)) continue;
      const sections = vm.sections.map((sec) => {
        const hasUnread = sec.messageIds.some((id) => unreadIds.has(id) || (focusedId !== null && id === focusedId));
        return {
          ...sec,
          defaultOpen: hasUnread ? true : Boolean(sec.defaultOpen),
          lockedOpen: hasUnread,
        };
      });
      return {
        projectorId: String(vm.projectorId || "custom"),
        badge: String(vm.badge || "Projected"),
        headerFacts: Array.isArray(vm.headerFacts) ? vm.headerFacts : [],
        sections,
      };
    }
    return null;
  }

  function handoffOffloadProjector(input) {
    const messages = input && Array.isArray(input.messages) ? input.messages : [];
    if (messages.length < 3) return null;

    let latestHandoff = null;
    let latestOffload = null;
    let hasWorkflowSignal = false;
    for (const m of messages) {
      const meta = m.meta && typeof m.meta === "object" ? m.meta : {};
      const labels = m.labels && typeof m.labels === "object" ? m.labels : {};
      const data = meta.data && typeof meta.data === "object" && !Array.isArray(meta.data) ? meta.data : null;
      if (data && data.schema === "handoff/v1") {
        latestHandoff = data;
        hasWorkflowSignal = true;
      }
      if (data && data.schema === "offload-result/v1") {
        latestOffload = data;
        hasWorkflowSignal = true;
      } else if (meta.offload_result && typeof meta.offload_result === "object") {
        latestOffload = meta.offload_result;
        hasWorkflowSignal = true;
      }
      if (meta.offload_carrier || labels.kind === "offload" || labels.kind === "offload_carrier") {
        hasWorkflowSignal = true;
      }
      if (meta.loop_guard && meta.loop_guard.tripped) {
        hasWorkflowSignal = true;
      }
    }
    if (!hasWorkflowSignal) return null;

    const headerFacts = [];
    if (latestHandoff) {
      if (latestHandoff.status) {
        const st = String(latestHandoff.status);
        headerFacts.push({
          label: "status",
          value: st,
          tone: st === "ready" || st === "ready_for_review" || st === "done" || st === "completed" ? "ok" : st === "blocked" || st === "failed" ? "warn" : "",
        });
      }
      if (latestHandoff.branch) headerFacts.push({ label: "branch", value: String(latestHandoff.branch) });
      if (latestHandoff.commit) headerFacts.push({ label: "commit", value: String(latestHandoff.commit).slice(0, 12) });
      if (Array.isArray(latestHandoff.checks) && latestHandoff.checks.length > 0) {
        const pass = latestHandoff.checks.filter((c) => c && (c.outcome === "pass" || c.status === "pass")).length;
        const fail = latestHandoff.checks.filter((c) => c && (c.outcome === "fail" || c.status === "fail")).length;
        headerFacts.push({
          label: "checks",
          value: pass + " pass" + (fail > 0 ? " / " + fail + " fail" : ""),
          tone: fail > 0 ? "warn" : "ok",
        });
      }
    }
    if (latestOffload) {
      if (latestOffload.exit_code !== undefined && latestOffload.exit_code !== null) {
        headerFacts.push({
          label: "exit",
          value: String(latestOffload.exit_code),
          tone: Number(latestOffload.exit_code) === 0 ? "ok" : "warn",
        });
      }
      if (latestOffload.host) headerFacts.push({ label: "host", value: String(latestOffload.host) });
      if (typeof latestOffload.duration_ms === "number") headerFacts.push({ label: "time", value: latestOffload.duration_ms + "ms" });
    }

    const rootId = messages[0].id;
    let latestPrimaryId = null;
    for (let i = messages.length - 1; i >= 1; i--) {
      if (!isNoiseReplyMessage(messages[i])) {
        latestPrimaryId = messages[i].id;
        break;
      }
    }

    const primaryIds = [];
    const earlierIds = [];
    const noiseIds = [];
    for (const m of messages) {
      if (m.id === rootId || m.id === latestPrimaryId || m.kind === "steer" || m.kind === "ask") {
        primaryIds.push(m.id);
      } else if (isNoiseReplyMessage(m)) {
        noiseIds.push(m.id);
      } else {
        earlierIds.push(m.id);
      }
    }

    const foldedCount = earlierIds.length + noiseIds.length;
    if (foldedCount === 0 && headerFacts.length === 0) return null;

    const sections = [];
    if (primaryIds.length > 0) {
      sections.push({ id: "primary", title: "Key Messages", defaultOpen: true, kind: "primary", messageIds: primaryIds });
    }
    if (earlierIds.length > 0) {
      sections.push({ id: "earlier", title: "Earlier Rounds", defaultOpen: false, kind: "collapsed", messageIds: earlierIds });
    }
    if (noiseIds.length > 0) {
      sections.push({ id: "noise", title: "Internal & Noise", defaultOpen: false, kind: "noise", messageIds: noiseIds });
    }
    return {
      projectorId: "handoff-offload",
      badge: foldedCount > 0 ? "Projected · " + foldedCount + " folded" : "Handoff summary",
      headerFacts,
      sections,
    };
  }

  function approvalReviewProjector(input) {
    const messages = input && Array.isArray(input.messages) ? input.messages : [];
    if (messages.length < 3) return null;

    let hasApprovalSignal = false;
    let decision = null;
    let decider = null;
    let latestDecisionId = null;
    for (const m of messages) {
      const meta = m.meta && typeof m.meta === "object" ? m.meta : {};
      const labels = m.labels && typeof m.labels === "object" ? m.labels : {};
      const data = meta.data && typeof meta.data === "object" && !Array.isArray(meta.data) ? meta.data : null;
      const appObj = meta.approval || meta.task_approval || (data && data.schema === "approval/v1" ? data : null);
      if (labels.kind === "approval" || appObj) {
        hasApprovalSignal = true;
        if (appObj && appObj.decision) {
          decision = String(appObj.decision);
          decider = appObj.decided_by_name || appObj.decided_by || m.from_name || null;
          latestDecisionId = m.id;
        }
      }
    }
    if (!hasApprovalSignal) return null;

    const headerFacts = [];
    if (decision) {
      headerFacts.push({
        label: "decision",
        value: decision,
        tone: decision === "approved" ? "ok" : "warn",
      });
    } else {
      headerFacts.push({ label: "decision", value: "waiting_human", tone: "warn" });
    }
    if (decider) headerFacts.push({ label: "by", value: shortSessionName(String(decider)) });

    const rootId = messages[0].id;
    const primaryIds = [];
    const earlierIds = [];
    const noiseIds = [];
    for (const m of messages) {
      if (m.id === rootId || m.id === latestDecisionId || m.kind === "steer" || m.kind === "ask") {
        primaryIds.push(m.id);
      } else if (isNoiseReplyMessage(m)) {
        noiseIds.push(m.id);
      } else {
        earlierIds.push(m.id);
      }
    }

    const foldedCount = earlierIds.length + noiseIds.length;
    if (foldedCount === 0) return null;

    const sections = [];
    if (primaryIds.length > 0) {
      sections.push({ id: "primary", title: "Approval Thread", defaultOpen: true, kind: "primary", messageIds: primaryIds });
    }
    if (earlierIds.length > 0) {
      sections.push({ id: "earlier", title: "Intermediate Updates", defaultOpen: false, kind: "collapsed", messageIds: earlierIds });
    }
    if (noiseIds.length > 0) {
      sections.push({ id: "noise", title: "Internal & Noise", defaultOpen: false, kind: "noise", messageIds: noiseIds });
    }
    return {
      projectorId: "approval-review",
      badge: "Projected · " + foldedCount + " folded",
      headerFacts,
      sections,
    };
  }

  const THREAD_PROJECTORS = [handoffOffloadProjector, approvalReviewProjector];

  function renderThreadDrawer(data, unreadIds) {
    state.threadLastData = data;
    const rootId = data.root_id;
    const messages = Array.isArray(data.messages) ? data.messages : [];
    const reactionsMap = data.reactions || {};

    el("thread-title").textContent = "Thread #" + rootId + " (" + messages.length + ")";
    const badgeEl = el("thread-proj-badge");
    const rawToggleEl = el("thread-raw-toggle");
    const factsEl = el("thread-facts");
    const box = el("thread-messages");
    box.replaceChildren();

    const vm = safeProjectThread({ rootId, messages, reactions: reactionsMap, unreadIds: unreadIds || new Set() }, THREAD_PROJECTORS);
    if (!vm) {
      if (badgeEl) badgeEl.classList.add("hidden");
      if (rawToggleEl) rawToggleEl.classList.add("hidden");
      if (factsEl) {
        factsEl.replaceChildren();
        factsEl.classList.add("hidden");
      }
      for (const m of messages) {
        box.appendChild(renderMessageRow(m, reactionsMap, false));
      }
      return;
    }

    const isRaw = Boolean(state.threadRawMode.get(rootId));
    if (badgeEl) {
      badgeEl.textContent = isRaw ? "Raw chronological" : vm.badge;
      badgeEl.classList.remove("hidden");
    }
    if (rawToggleEl) {
      rawToggleEl.textContent = isRaw ? "Projected" : "Raw";
      rawToggleEl.setAttribute("aria-pressed", isRaw ? "true" : "false");
      rawToggleEl.classList.toggle("active", isRaw);
      rawToggleEl.classList.remove("hidden");
    }

    if (isRaw) {
      if (factsEl) {
        factsEl.replaceChildren();
        factsEl.classList.add("hidden");
      }
      for (const m of messages) {
        box.appendChild(renderMessageRow(m, reactionsMap, false));
      }
      return;
    }

    if (factsEl) {
      factsEl.replaceChildren();
      if (vm.headerFacts.length > 0) {
        for (const f of vm.headerFacts) {
          const item = mk("span", "thread-fact" + (f.tone ? " thread-fact-" + f.tone : ""));
          item.appendChild(mk("span", "thread-fact-label", f.label + ":"));
          item.appendChild(mk("span", "thread-fact-val", f.value));
          factsEl.appendChild(item);
        }
        factsEl.classList.remove("hidden");
      } else {
        factsEl.classList.add("hidden");
      }
    }

    const byMsgId = new Map();
    for (const m of messages) byMsgId.set(m.id, m);

    let secState = state.threadSectionState.get(rootId);
    if (!secState) {
      secState = new Map();
      state.threadSectionState.set(rootId, secState);
    }

    for (const sec of vm.sections) {
      let open = sec.lockedOpen ? true : secState.has(sec.id) ? secState.get(sec.id) : sec.defaultOpen;
      if (sec.lockedOpen) secState.set(sec.id, true);

      const secEl = mk("div", "thread-sec" + (sec.kind === "noise" ? " thread-sec-noise" : ""));
      secEl.dataset.sectionId = sec.id;

      const headBtn = mk("button", "thread-sec-head");
      headBtn.type = "button";
      headBtn.dataset.sectionId = sec.id;
      headBtn.setAttribute("aria-expanded", open ? "true" : "false");
      const chev = mk("span", "data-chev", open ? "▾" : "▸");
      headBtn.appendChild(chev);
      headBtn.appendChild(mk("span", "", sec.title));
      headBtn.appendChild(mk("span", "thread-sec-count", "(" + sec.messageIds.length + ")"));
      if (sec.lockedOpen) {
        headBtn.appendChild(mk("span", "thread-new-dot", "new"));
      }

      const bodyEl = mk("div", open ? "thread-sec-body" : "thread-sec-body hidden");
      for (const mid of sec.messageIds) {
        const msg = byMsgId.get(mid);
        if (msg) bodyEl.appendChild(renderMessageRow(msg, reactionsMap, false));
      }

      headBtn.addEventListener("click", () => {
        open = !open;
        secState.set(sec.id, open);
        bodyEl.classList.toggle("hidden", !open);
        chev.textContent = open ? "▾" : "▸";
        headBtn.setAttribute("aria-expanded", open ? "true" : "false");
      });

      secEl.appendChild(headBtn);
      secEl.appendChild(bodyEl);
      box.appendChild(secEl);
    }
  }

  async function openThread(id) {
    state.openThreadId = id;
    const res = await fetch("/api/thread/" + encodeURIComponent(String(id)));
    if (!res.ok) return;
    const data = await res.json();
    const msgs = Array.isArray(data.messages) ? data.messages : [];
    const prevMax = state.threadSeenMaxId.get(data.root_id);
    const unreadIds = new Set();
    let maxId = prevMax !== undefined ? prevMax : 0;
    for (const m of msgs) {
      if (prevMax !== undefined && m.id > prevMax) unreadIds.add(m.id);
      if (m.id > maxId) maxId = m.id;
    }
    state.threadSeenMaxId.set(data.root_id, maxId);
    renderThreadDrawer(data, unreadIds);
    el("thread-drawer").classList.remove("hidden");
    const grid = document.querySelector(".messages-grid");
    if (grid) grid.classList.add("with-thread");
    if (state.view !== "messages") setView("messages", null);
  }
  if (el("thread-raw-toggle")) {
    el("thread-raw-toggle").addEventListener("click", () => {
      if (!state.threadLastData) return;
      const rid = state.threadLastData.root_id;
      const nextRaw = !Boolean(state.threadRawMode.get(rid));
      state.threadRawMode.set(rid, nextRaw);
      renderThreadDrawer(state.threadLastData, new Set());
    });
  }
  el("thread-close").addEventListener("click", () => {
    state.openThreadId = null;
    state.threadLastData = null;
    el("thread-drawer").classList.add("hidden");
    const grid = document.querySelector(".messages-grid");
    if (grid) grid.classList.remove("with-thread");
  });

  function updateCrumb(data) {
    const crumb = el("ws-crumb");
    if (!crumb) return;
    crumb.replaceChildren();
    if (state.view === "detail") {
      const s = findSelectedSession();
      if (s) {
        crumb.appendChild(mk("strong", "", deriveAppName(s)));
        crumb.appendChild(mk("span", "sep", "/"));
        crumb.appendChild(mk("span", "", s.name));
        if (s.agent) {
          crumb.appendChild(mk("span", "sep", "·"));
          crumb.appendChild(mk("span", "mono", s.agent));
        }
        if (s.model) {
          crumb.appendChild(mk("span", "sep", "·"));
          crumb.appendChild(mk("span", "mono", s.model));
        }
        return;
      }
    }
    const labels = {
      inbox: "Waiting on you",
      apps: "Live sessions",
      tasks: "Tasks across all hosts",
      scheduled: "Scheduled queue",
      messages: "Feed & threads",
    };
    crumb.appendChild(mk("strong", "", labels[state.view] || "peer-bus"));
    crumb.appendChild(mk("span", "sep", "·"));
    crumb.appendChild(mk("span", "mono", (data.sessions ? data.sessions.length : 0) + " sessions · " + (data.tasks ? data.tasks.length : 0) + " tasks"));
  }

  function populateTargetSelects(data) {
    const targets = [];
    for (const s of data.sessions || []) {
      targets.push({ value: s.id, label: shortSessionName(s.name) });
    }
    for (const c of data.channels || []) {
      targets.push({ value: "#" + c.channel, label: "#" + c.channel });
    }
    targets.push({ value: "all", label: "all" });

    for (const id of ["steer-target", "sched-target"]) {
      const sel = el(id);
      if (!sel) continue;
      const prev = sel.value;
      sel.replaceChildren();
      for (const item of targets) {
        const opt = mk("option", "", item.label);
        opt.value = item.value;
        sel.appendChild(opt);
      }
      if (prev && targets.some((t) => t.value === prev)) sel.value = prev;
    }
    syncComposerTarget();
  }

  function syncComposerTarget() {
    const sel = el("steer-target");
    if (!sel) return;
    if (state.view === "detail" && state.selectedSessionId) {
      sel.value = state.selectedSessionId;
    }
  }

  if (el("steer-dock")) {
    el("steer-dock").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const to = el("steer-target").value.trim();
      const kind = el("steer-kind").value.trim() || "ask";
      const text = el("steer-input").value.trim();
      if (!to || !text) return;
      try {
        await apiPost("/api/send", { to, kind, text });
        el("steer-input").value = "";
        showToast("Sent " + kind + " to " + to);
        await loadSnapshot();
      } catch (e) {
        showToast(e instanceof Error ? e.message : String(e), true);
      }
    });
  }

  function formatRamGb(mb) {
    const gb = (Number(mb) || 0) / 1024;
    return gb >= 10 ? String(Math.round(gb)) : gb.toFixed(1);
  }

  function renderNodes(data) {
    const sec = el("nodes-strip-sec");
    const list = el("nodes-strip-list");
    const metaEl = el("nodes-strip-meta");
    if (!sec || !list) return;
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    list.replaceChildren();
    if (nodes.length === 0) {
      sec.classList.add("hidden");
      return;
    }
    sec.classList.remove("hidden");

    const totalBusy = nodes.reduce((acc, n) => acc + (n.telemetry ? n.telemetry.slots_busy : 0), 0);
    const totalMax = nodes.reduce((acc, n) => acc + (n.telemetry ? n.telemetry.slots_max : 0), 0);
    const drainingCount = nodes.filter((n) => n.telemetry && n.telemetry.draining).length;
    if (metaEl) {
      metaEl.textContent =
        nodes.length + " online · " + totalBusy + "/" + totalMax + " slots" +
        (drainingCount > 0 ? " · " + drainingCount + " draining" : "");
    }

    for (const n of nodes) {
      const tel = n.telemetry;
      if (!tel) continue;
      const card = mk("article", "node-card" + (tel.draining ? " is-draining" : ""));
      card.dataset.nodeId = n.id;

      const top = mk("div", "node-top");
      const ident = mk("div", "node-ident");
      const dotCls = tel.draining
        ? "dot dot-warn"
        : tel.slots_busy >= tel.slots_max || tel.load_ratio > tel.max_load_ratio
          ? "dot dot-err"
          : tel.slots_busy > 0
            ? "dot dot-accent"
            : "dot dot-ok";
      ident.appendChild(mk("span", dotCls));
      ident.appendChild(mk("span", "node-host", n.host || n.name));
      const osDesc = (tel.distro && tel.distro !== tel.platform ? tel.distro + " · " : "") + tel.platform + "/" + tel.arch;
      ident.appendChild(mk("span", "node-os", osDesc));
      top.appendChild(ident);

      const topRight = mk("div", "node-top-right");
      if (tel.draining) {
        topRight.appendChild(mk("span", "node-badge-draining", "draining"));
      }
      topRight.appendChild(mk("span", "node-slots", "slots " + tel.slots_busy + "/" + tel.slots_max));
      top.appendChild(topRight);
      card.appendChild(top);

      const meterRow = mk("div", "node-meter-row");
      const pct = Math.max(0, Math.min(100, Math.round((Number(tel.load_ratio) || 0) * 100)));
      const meterCls =
        tel.load_ratio > tel.max_load_ratio
          ? "node-load-meter load-high"
          : tel.load_ratio >= tel.max_load_ratio * 0.75
            ? "node-load-meter load-warn"
            : "node-load-meter";
      const meter = mk("progress", meterCls);
      meter.setAttribute("max", "100");
      meter.setAttribute("value", String(pct));
      meter.setAttribute("aria-label", "CPU load ratio " + pct + "%");
      meterRow.appendChild(meter);
      meterRow.appendChild(mk("span", "", "load " + Number(tel.load_ratio || 0).toFixed(2)));
      meterRow.appendChild(mk("span", "", formatRamGb(tel.mem_free_mb) + "/" + formatRamGb(tel.mem_total_mb) + "G"));
      card.appendChild(meterRow);

      const caps = Array.isArray(n.capabilities) ? n.capabilities.slice(0, 8) : [];
      if (caps.length > 0) {
        const capWrap = mk("div", "node-caps");
        for (const c of caps) {
          capWrap.appendChild(mk("span", "node-cap-chip", c));
        }
        card.appendChild(capWrap);
      }

      const activeTasks = Array.isArray(n.active_tasks) ? n.active_tasks : [];
      if (activeTasks.length > 0) {
        const taskWrap = mk("div", "node-tasks");
        for (const t of activeTasks) {
          const chip = mk("div", "node-task-chip");
          chip.dataset.taskId = String(t.id);
          chip.appendChild(mk("span", "node-task-label", "#" + t.id + " " + t.title));
          if (state.supervisor) {
            const cancelBtn = mk("button", "btn-danger-quiet btn-compact", "Cancel");
            cancelBtn.type = "button";
            cancelBtn.dataset.cancelTaskId = String(t.id);
            cancelBtn.addEventListener("click", async () => {
              try {
                await apiPost("/api/tasks/" + t.id + "/cancel", {});
                showToast("Cancelled task #" + t.id);
                await loadSnapshot();
              } catch (e) {
                showToast(e instanceof Error ? e.message : String(e), true);
              }
            });
            chip.appendChild(cancelBtn);
          }
          taskWrap.appendChild(chip);
        }
        card.appendChild(taskWrap);
      }

      if (state.supervisor) {
        const foot = mk("div", "node-foot");
        foot.appendChild(mk("span", "muted mono", "seen " + formatAge(n.age_seconds) + " ago"));
        const nextAction = tel.draining ? "resume" : "drain";
        const actionBtn = mk("button", "ghost-btn btn-inline", tel.draining ? "Resume" : "Drain");
        actionBtn.type = "button";
        actionBtn.dataset.nodeAction = nextAction;
        actionBtn.addEventListener("click", async () => {
          try {
            await apiPost("/api/nodes/" + encodeURIComponent(n.id) + "/" + nextAction, {});
            showToast((nextAction === "drain" ? "Drain" : "Resume") + " sent to " + (n.host || n.name));
            await loadSnapshot();
          } catch (e) {
            showToast(e instanceof Error ? e.message : String(e), true);
          }
        });
        foot.appendChild(actionBtn);
        card.appendChild(foot);
      }

      list.appendChild(card);
    }
  }

  function renderSnapshot(data) {
    state.snapshot = data;
    state.supervisor = Boolean(data.supervisor);
    state.transcriptsEnabled = Boolean(data.transcripts_enabled);
    state.actor = data.actor || null;
    state.nameById = buildNameMap(data);

    el("backend-badge").textContent = data.backend || "-";
    el("mode-badge").textContent = state.supervisor ? (state.actor && state.actor.name ? state.actor.name : "supervisor") : "read-only";
    const { liveCount } = buildSessionTrees(data.sessions || [], buildTaskOwnerMap(data.tasks));
    el("roster-count").textContent = String(liveCount);
    el("nav-seq-count").textContent = "#" + (data.latest_event_seq || 0);
    if (data.tailscale_host && el("conn-host")) {
      el("conn-host").textContent = data.tailscale_host;
      if (el("m-conn-text")) el("m-conn-text").textContent = data.tailscale_host;
    }

    el("steer-dock").classList.toggle("hidden", !state.supervisor);
    el("open-task-btn").classList.toggle("hidden", !state.supervisor);
    el("open-schedule-btn").classList.toggle("hidden", !state.supervisor);

    renderRosterInto(el("roster-list"), data);
    renderRosterInto(el("mobile-roster-list"), data);
    renderChannels(data.channels);
    renderNodes(data);
    renderInbox(data);
    renderTasks(data.tasks);
    renderScheduled(data.scheduled);
    renderMessages(data.messages, data.reactions || {});
    populateTargetSelects(data);
    updateCrumb(data);
    if (state.view === "detail") renderDetail(data);
  }

  async function loadSnapshot() {
    const params = new URLSearchParams();
    if (state.channel) params.set("channel", state.channel);
    if (state.label) params.append("label", state.label);
    if (state.search) params.set("search", state.search);
    if (state.pinnedOnly) params.set("pinned", "1");
    const qs = params.toString();
    const res = await fetch("/api/snapshot" + (qs ? "?" + qs : ""));
    if (res.status === 401) {
      state.authRequired = true;
      showAuthGate();
      return;
    }
    state.authRequired = false;
    if (!res.ok) return;
    const data = await res.json();
    renderSnapshot(data);
    if (state.openThreadId !== null) {
      void openThread(state.openThreadId);
    }
    if (state.view === "detail" && state.detailSubtab === "transcript" && state.selectedSessionId && state.transcriptsEnabled) {
      void loadTranscript(state.selectedSessionId);
    }
  }

  if (el("inbox-toggle-idle")) {
    el("inbox-toggle-idle").addEventListener("click", () => {
      state.showIdleApps = !state.showIdleApps;
      if (state.snapshot) renderInbox(state.snapshot);
    });
  }

  if (el("pulse-agents-btn")) {
    el("pulse-agents-btn").addEventListener("click", () => {
      if (typeof window !== "undefined" && window.innerWidth <= 760) {
        setView("apps");
      } else if (el("inbox-apps-list")) {
        el("inbox-apps-list").scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  }
  if (el("pulse-nodes-btn")) {
    el("pulse-nodes-btn").addEventListener("click", () => {
      const sec = el("nodes-strip-sec");
      if (sec && !sec.classList.contains("hidden")) {
        sec.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  }
  if (el("pulse-tasks-btn")) {
    el("pulse-tasks-btn").addEventListener("click", () => {
      setView("tasks");
    });
  }

  el("filter-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    state.channel = el("filter-channel").value.trim();
    state.label = el("filter-label").value.trim();
    state.search = el("filter-search").value.trim();
    void loadSnapshot();
  });
  if (el("filter-pinned")) {
    el("filter-pinned").addEventListener("click", () => {
      state.pinnedOnly = !state.pinnedOnly;
      el("filter-pinned").setAttribute("aria-pressed", state.pinnedOnly ? "true" : "false");
      el("filter-pinned").classList.toggle("active", state.pinnedOnly);
      void loadSnapshot();
    });
  }
  el("filter-reset").addEventListener("click", () => {
    state.channel = "";
    state.label = "";
    state.search = "";
    state.pinnedOnly = false;
    el("filter-channel").value = "";
    el("filter-label").value = "";
    el("filter-search").value = "";
    if (el("filter-pinned")) {
      el("filter-pinned").setAttribute("aria-pressed", "false");
      el("filter-pinned").classList.remove("active");
    }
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

  function setLiveStatus(live) {
    const hostLabel = (state.snapshot && state.snapshot.tailscale_host) || (live ? "live" : "reconnecting");
    const dot = el("sse-dot");
    const mDot = el("m-sse-dot");
    if (dot) {
      dot.className = live ? "dot status-live" : "dot status-connecting";
    }
    if (mDot) {
      mDot.className = live ? "dot status-live" : "dot status-connecting";
    }
    if (el("conn-host")) el("conn-host").textContent = hostLabel;
    if (el("m-conn-text")) el("m-conn-text").textContent = hostLabel;
  }

  function scheduleSseReconnect() {
    if (state.sseRetryTimer || state.authRequired) return;
    state.sseRetryTimer = setTimeout(() => {
      state.sseRetryTimer = null;
      if (state.sse || state.authRequired) return;
      void loadSnapshot()
        .catch(() => {})
        .finally(() => {
          if (!state.sse && !state.authRequired) connectSse();
        });
    }, 1500);
  }

  function connectSse() {
    if (state.sse) return;
    const es = new EventSource("/api/events");
    state.sse = es;
    const onLive = () => {
      const recovered = Boolean(state.sseWasDown);
      state.sseWasDown = false;
      setLiveStatus(true);
      if (recovered) void loadSnapshot();
    };
    es.onopen = onLive;
    es.addEventListener("ready", onLive);
    es.addEventListener("changed", () => {
      void loadSnapshot();
    });
    es.onerror = () => {
      state.sseWasDown = true;
      setLiveStatus(false);
      // If the browser permanently closed EventSource (e.g. server restart / reset),
      // tear it down and reconnect cleanly on a short timer.
      if (es.readyState === 2) {
        try { es.close(); } catch {}
        if (state.sse === es) state.sse = null;
        scheduleSseReconnect();
      }
    };
  }

  if (typeof window !== "undefined") {
    window.__peerBusUiHelpers = Object.freeze({
      isSafeHttpUrl,
      hasUnsafeJsonInteger,
      inspectJsonInString,
      hasMarkdownCues,
      middleTruncateToken,
      renderMarkdownDom,
      renderJsonNode,
      renderDataBlock,
      validateThreadViewModel,
      safeProjectThread,
      THREAD_PROJECTORS,
      openThread,
      renderThreadDrawer,
      detectSessionError,
      humanizeSessionLabel,
      parseHumanMessage,
      getState: () => state,
    });
  }

  void loadSnapshot().then(() => {
    if (!state.authRequired) {
      connectSse();
    }
  });
})();
`;
