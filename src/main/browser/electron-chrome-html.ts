/**
 * Standalone window chrome HTML and layout constants for TideHand's detached
 * built-in browser window (`WebContentsView` host).
 */

export const CHROME_TOOLBAR_HEIGHT = 50;
export const CHROME_ACTION_SCHEME = 'tidehand-browser-chrome:';

export function buildBrowserChromeHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root {
    --bg: #f5f3f0;
    --surface: #ffffff;
    --border: rgba(24, 24, 24, 0.1);
    --text: #181818;
    --muted: #6a6a6a;
    --accent: #e35a42;
    --accent-fg: #ffffff;
    --hover: rgba(24, 24, 24, 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #1c1b1a;
      --surface: #252422;
      --border: rgba(255, 255, 255, 0.12);
      --text: #f5f3f0;
      --muted: #a3a09a;
      --hover: rgba(255, 255, 255, 0.08);
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%; overflow: hidden;
    background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif;
    font-size: 13px; -webkit-user-select: none;
  }
  .bar {
    height: ${CHROME_TOOLBAR_HEIGHT}px;
    display: flex; align-items: center; gap: 8px;
    padding: 0 12px 0 80px;
    border-bottom: 1px solid var(--border);
    -webkit-app-region: drag;
  }
  .nodrag { -webkit-app-region: no-drag; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 999px;
    background: var(--surface); border: 1px solid var(--border);
    font-weight: 500; font-size: 12px; white-space: nowrap;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); flex-shrink: 0; }
  .dot.slate { background: #64748b; }
  .dot.sage { background: #4d7c6f; }
  .dot.amber { background: #d97706; }
  .dot.ink { background: #3f3f46; }
  .btn {
    border: none; background: transparent; color: var(--text);
    width: 28px; height: 28px; border-radius: 8px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 14px;
  }
  .btn:hover:not(:disabled) { background: var(--hover); }
  .btn:disabled { opacity: 0.35; cursor: default; }
  .tabs {
    display: flex; align-items: center; gap: 4px; max-width: 340px; overflow-x: auto;
  }
  .tab {
    display: inline-flex; align-items: center; gap: 6px; max-width: 150px;
    padding: 4px 8px; border-radius: 8px; border: 1px solid transparent;
    background: transparent; color: var(--muted); cursor: pointer; font-size: 12px;
  }
  .tab.active {
    background: var(--surface); border-color: var(--border); color: var(--text); font-weight: 500;
  }
  .tab-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tab-close { font-size: 12px; opacity: 0.6; padding: 0 2px; }
  .tab-close:hover { opacity: 1; }
  .url-form { flex: 1; display: flex; min-width: 140px; }
  .url-input {
    width: 100%; height: 30px; padding: 0 12px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--surface); color: var(--text);
    font-size: 12.5px; outline: none;
  }
  .url-input:focus { border-color: var(--accent); }
  .cta {
    height: 30px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--border);
    background: var(--surface); color: var(--text); cursor: pointer;
    font-size: 12px; font-weight: 500; white-space: nowrap;
  }
  .cta.primary {
    background: var(--accent); color: var(--accent-fg); border-color: var(--accent);
  }
</style>
</head>
<body>
  <div class="bar">
    <span class="pill nodrag" id="profile-pill"><span class="dot" id="profile-dot"></span><span id="profile-name">Default</span></span>
    <button class="btn nodrag" id="btn-back" title="Back">&#8592;</button>
    <button class="btn nodrag" id="btn-fwd" title="Forward">&#8594;</button>
    <button class="btn nodrag" id="btn-reload" title="Reload">&#8635;</button>
    <div class="tabs nodrag" id="tabs"></div>
    <button class="btn nodrag" id="btn-new" title="New tab">+</button>
    <form class="url-form nodrag" id="url-form"><input class="url-input" id="url-input" placeholder="https://..." /></form>
    <button class="cta nodrag" id="btn-takeover">Take over</button>
  </div>
<script>
  function send(action, payload) {
    const q = new URLSearchParams({ action, ...(payload || {}) });
    window.location.href = '${CHROME_ACTION_SCHEME}//' + action + '?' + q.toString();
  }
  document.getElementById('btn-back').onclick = () => send('back');
  document.getElementById('btn-fwd').onclick = () => send('forward');
  document.getElementById('btn-reload').onclick = () => send('reload');
  document.getElementById('btn-new').onclick = () => send('newTab');
  document.getElementById('url-form').onsubmit = (e) => {
    e.preventDefault();
    const val = document.getElementById('url-input').value.trim();
    if (val) send('navigate', { url: val });
  };
  let currentTakeover = false;
  document.getElementById('btn-takeover').onclick = () => {
    send(currentTakeover ? 'releaseTakeover' : 'takeover');
  };
  window.__thUpdateChrome = function(state) {
    document.getElementById('profile-name').textContent = state.profileName || 'Default';
    const dot = document.getElementById('profile-dot');
    dot.className = 'dot ' + (state.profileColor || 'coral');
    const back = document.getElementById('btn-back');
    const fwd = document.getElementById('btn-fwd');
    back.disabled = !state.canGoBack;
    fwd.disabled = !state.canGoForward;
    const urlInput = document.getElementById('url-input');
    if (document.activeElement !== urlInput) {
      urlInput.value = state.url && state.url !== 'about:blank' ? state.url : '';
    }
    currentTakeover = Boolean(state.takeover && state.takeover.active);
    const btn = document.getElementById('btn-takeover');
    if (currentTakeover) {
      btn.className = 'cta primary nodrag';
      btn.textContent = state.takeover.by === 'bot' ? 'Done, resume BOT' : 'Resume automation';
    } else {
      btn.className = 'cta nodrag';
      btn.textContent = 'Take over';
    }
    const tabsEl = document.getElementById('tabs');
    tabsEl.innerHTML = '';
    for (const tab of (state.tabs || [])) {
      const el = document.createElement('div');
      el.className = 'tab' + (tab.active ? ' active' : '');
      const title = document.createElement('span');
      title.className = 'tab-title';
      title.textContent = tab.title || (tab.url && tab.url !== 'about:blank' ? tab.url.replace(/^https?:\\/\\//, '') : 'New Tab');
      el.appendChild(title);
      el.onclick = () => send('selectTab', { tabId: tab.tabId });
      if ((state.tabs || []).length > 1) {
        const close = document.createElement('span');
        close.className = 'tab-close';
        close.textContent = '×';
        close.onclick = (ev) => { ev.stopPropagation(); send('closeTab', { tabId: tab.tabId }); };
        el.appendChild(close);
      }
      tabsEl.appendChild(el);
    }
  };
</script>
</body>
</html>`;
}
