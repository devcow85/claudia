export class ApiError extends Error {
  constructor(data, status) { super(data.error || 'Something went wrong'); this.data = data; this.code = data.code; this.status = status; }
}

export async function api(op, body = {}) {
  let r;
  try {
    r = await fetch('/api/' + op, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new ApiError({ code: 'local_down', error: 'Lost contact with the app. Please restart Claudia.' }, 0);
  }
  let data;
  try { data = await r.json(); } catch { data = { error: r.status === 401 ? 'Session expired. Please restart Claudia.' : 'Server error ' + r.status, code: r.status === 401 ? 'unauthorized' : 'http' }; }
  if (!r.ok) throw new ApiError(data, r.status);
  return data;
}

export async function getHosts() {
  const r = await fetch('/api/hosts');
  if (!r.ok) return { hosts: [], localUser: '' };
  return r.json();
}

// Keep a "life" websocket open so the app process knows a window is alive.
let lifeWs = null;
let lastDirty = 0;
let lastTitle = '';
export function reportTitle(t) {
  lastTitle = t;
  document.title = t || 'Claudia';
  try { if (lifeWs && lifeWs.readyState === 1) lifeWs.send('title:' + t); } catch {}
}
export function reportDirty(n) {
  lastDirty = n;
  try { if (lifeWs && lifeWs.readyState === 1) lifeWs.send('dirty:' + n); } catch {}
}

export function keepLife() {
  let ws;
  const open = () => {
    ws = lifeWs = new WebSocket(`ws://${location.host}/ws/life`);
    ws.onopen = () => { lastDrag = ''; reportDirty(lastDirty); reportTitle(lastTitle); reportDrag(); };
    const ping = setInterval(() => { try { ws.send('p'); } catch {} }, 20000);
    ws.onclose = () => { clearInterval(ping); setTimeout(open, 2000); };
  };
  open();
}

// Native window: tell the app which part of the top strip may drag the window.
let lastDrag = '';
export function reportDrag() {
  if (!document.documentElement.classList.contains('native')) return;
  const h = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--titlebar-h')) || 38;
  const no = [...document.querySelectorAll('.topbar button, .topbar .cmd-center, .overlay, .modal')]
    .map((e) => e.getBoundingClientRect()).filter((r) => r.width && r.top < h)
    .map((r) => [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]);
  const msg = 'drag:' + JSON.stringify({ h: document.querySelector('.overlay') ? 0 : h, no });
  if (msg === lastDrag) return;
  try { if (lifeWs && lifeWs.readyState === 1) { lifeWs.send(msg); lastDrag = msg; } } catch {}
}

// app info (version, native window) — fetched once
let infoP = null;
export function appInfo() {
  if (!infoP) infoP = fetch('/api/info').then((r) => r.json()).catch(() => ({}));
  return infoP;
}
