import claudeMark from './assets/claude-mark.png';
import claudeLine from './assets/claude-mark-line.png';
// Small DOM + overlay helpers (no framework).

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const isMac = navigator.platform.toUpperCase().includes('MAC');
export const mod = isMac ? '⌘' : 'Ctrl+';

export const icons = {
  folder: '<span class="codicon codicon-folder"></span>',
  folderOpen: '<span class="codicon codicon-folder-opened"></span>',
  refresh: '<span class="codicon codicon-refresh"></span>',
  newFile: '<span class="codicon codicon-new-file"></span>',
  newFolder: '<span class="codicon codicon-new-folder"></span>',
  open: '<span class="codicon codicon-folder-opened"></span>',
  plug: '<span class="codicon codicon-plug"></span>',
  plus: '<span class="codicon codicon-add"></span>',
  close: '<span class="codicon codicon-close"></span>',
  chevDown: '<span class="codicon codicon-chevron-down"></span>',
  chevRight: '<span class="codicon codicon-chevron-right"></span>',
  collapse: '<span class="codicon codicon-collapse-all"></span>',
  gear: '<span class="codicon codicon-settings-gear"></span>',
  server: '<span class="codicon codicon-remote"></span>',
  spark: '<span class="codicon codicon-sparkle"></span>',
  maximize: '<span class="codicon codicon-screen-full"></span>',
  ports: '<span class="codicon codicon-plug"></span>',
  files: '<span class="codicon codicon-files"></span>',
  terminal: '<span class="codicon codicon-terminal"></span>',
  diamond: '<svg class="dia" viewBox="0 0 16 16"><path fill="currentColor" d="M3.6 2.5h8.8L15 6 8 14.2 1 6z"/><path fill="rgba(255,255,255,.35)" d="M5.6 2.5 6.9 6h2.2l1.3-3.5z"/><path fill="rgba(0,0,0,.18)" d="M1 6h14L8 14.2z"/></svg>',
  // outline version (same colour as other icons); the original colour image shows on the active tab only
  claude: `<span class="cl-ico"><span class="cl-line" style="-webkit-mask-image:url(${claudeLine});mask-image:url(${claudeLine})"></span><img class="cl-mark" src="${claudeMark}" alt=""></span>`,
  chat: '<span class="codicon codicon-comment-discussion"></span>',
  eject: '<span class="codicon codicon-debug-disconnect"></span>',
  cont: '<span class="codicon codicon-debug-continue"></span>',
  byKind: '<span class="codicon codicon-tag"></span>',
  byDate: '<span class="codicon codicon-calendar"></span>',
  bySession: '<span class="codicon codicon-comment-discussion"></span>',
  runSettings: '<span class="codicon codicon-settings"></span>',
  pull: '<span class="codicon codicon-repo-pull"></span>',
  push: '<span class="codicon codicon-repo-push"></span>',
  fetch: '<span class="codicon codicon-repo-fetch"></span>',
  check: '<span class="codicon codicon-check"></span>',
  branch: '<span class="codicon codicon-git-branch"></span>',
  scm: '<span class="codicon codicon-source-control"></span>',
  minus: '<span class="codicon codicon-remove"></span>',
  discard: '<span class="codicon codicon-discard"></span>',
  goFile: '<span class="codicon codicon-go-to-file"></span>',
  diff: '<span class="codicon codicon-diff"></span>',
  split: '<span class="codicon codicon-split-horizontal"></span>',
  sizes: '<span class="codicon codicon-database"></span>',
  server: '<span class="codicon codicon-server"></span>',
  splitDown: '<span class="codicon codicon-split-vertical"></span>',
  globe: '<span class="codicon codicon-globe"></span>',
  copy: '<span class="codicon codicon-copy"></span>',
  pin: '<span class="codicon codicon-pin"></span>',
  pinned: '<span class="codicon codicon-pinned"></span>',
  edit: '<span class="codicon codicon-edit"></span>',
  bell: '<span class="codicon codicon-bell"></span>',
  bellDot: '<span class="codicon codicon-bell-dot"></span>',
  warning: '<span class="codicon codicon-warning"></span>',
  error: '<span class="codicon codicon-error"></span>',
  info: '<span class="codicon codicon-info"></span>',
  pass: '<span class="codicon codicon-pass"></span>',
  clearAll: '<span class="codicon codicon-clear-all"></span>',
  sidebar: '<span class="codicon codicon-layout-sidebar-left"></span>',
  switch: '<span class="codicon codicon-arrow-swap"></span>',
  history: '<span class="codicon codicon-history"></span>',
  link: '<span class="codicon codicon-link-external"></span>',
};

const extColor = {
  js: '#cbcb41', mjs: '#cbcb41', cjs: '#cbcb41', jsx: '#519aba', ts: '#519aba', tsx: '#519aba', json: '#cbcb41',
  py: '#519aba', go: '#519aba', rs: '#e37933', c: '#519aba', h: '#a074c4', cpp: '#519aba', cc: '#519aba', hpp: '#a074c4',
  java: '#cc3e44', kt: '#a074c4', swift: '#e37933', rb: '#cc3e44', php: '#a074c4', sh: '#4d5a5e', bash: '#4d5a5e', zsh: '#4d5a5e',
  md: '#519aba', html: '#e37933', css: '#519aba', scss: '#f55385', yml: '#a074c4', yaml: '#a074c4', toml: '#6d8086',
  sql: '#f55385', xml: '#e37933', vue: '#8dc149', svelte: '#e37933', lua: '#519aba', txt: '#8b8e96',
  png: '#a074c4', jpg: '#a074c4', jpeg: '#a074c4', gif: '#a074c4', svg: '#cbcb41', zip: '#cc3e44', gz: '#cc3e44', tar: '#cc3e44',
};
const extIcon = {
  json: 'json', md: 'markdown', png: 'file-media', jpg: 'file-media', jpeg: 'file-media', gif: 'file-media', svg: 'file-media', webp: 'file-media',
  zip: 'file-zip', gz: 'file-zip', tar: 'file-zip', tgz: 'file-zip', bin: 'file-binary', so: 'file-binary', o: 'file-binary', exe: 'file-binary',
  txt: 'file', log: 'file', lock: 'file',
};
export function fileIcon(name) {
  const lower = name.toLowerCase();
  const ext = lower.includes('.') ? lower.split('.').pop() : '';
  const ic = extIcon[ext] || (extColor[ext] ? 'file-code' : 'file');
  const c = extColor[ext] || '#8b8e96';
  return `<span class="codicon codicon-${ic}" style="color:${c}"></span>`;
}

// ---------- toasts ----------
let toastBox;
// ---------- notification history (bell) ----------
const notes = [];
const noteSubs = new Set();
const emitNotes = () => noteSubs.forEach((f) => { try { f(); } catch {} });
export function notify(msg, kind = 'info') {
  notes.unshift({ msg: String(msg), kind, time: Date.now(), read: false });
  if (notes.length > 200) notes.pop();
  emitNotes();
}
export const notifications = {
  list: () => notes,
  unread: () => notes.filter((n) => !n.read).length,
  markRead() { notes.forEach((n) => (n.read = true)); emitNotes(); },
  clear() { notes.length = 0; emitNotes(); },
  subscribe(f) { noteSubs.add(f); return () => noteSubs.delete(f); },
};

let toastHandler = null;
export function setToastHandler(fn) {
  toastHandler = fn;
  return () => { if (toastHandler === fn) toastHandler = null; };
}

export function toast(msg, kind = '', ms = 3200) {
  notify(msg, kind === 'error' ? 'error' : kind === 'ok' ? 'success' : kind === 'warn' ? 'warning' : 'info');
  if (toastHandler) { toastHandler(kind); return; } // the workspace shows it in the bell panel instead
  if (!toastBox) { toastBox = h('div', { class: 'toasts' }); document.body.append(toastBox); }
  const t = h('div', { class: 'toast ' + kind }, msg);
  toastBox.append(t);
  setTimeout(() => t.remove(), kind === 'error' ? Math.max(ms, 6000) : ms);
}

// ---------- modals ----------
function overlay(content, onClose) {
  const ov = h('div', { class: 'overlay' }, content);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) onClose(); });
  document.body.append(ov);
  return ov;
}

/** Generic modal. fields: [{name,label,type,value,placeholder}] buttons: [{label,value,kind}] */
export function modal({ title, message, html, fields = [], buttons = [{ label: 'OK', value: true, kind: 'primary' }], cancelValue = null }) {
  return new Promise((resolve) => {
    const inputs = {};
    const prevFocus = document.activeElement;
    let ov;
    const done = (v) => {
      ov.remove();
      document.removeEventListener('keydown', onKey, true);
      try { prevFocus && prevFocus.focus && prevFocus.focus(); } catch {}
      resolve(v);
    };
    const collect = (v) => (fields.length ? (v === cancelValue ? null : { button: v, values: Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value])) }) : v);
    const box = h('div', { class: 'modal' },
      title && h('h3', {}, title),
      message && h('div', { class: 'msg' }, message),
      html,
      fields.map((f) => {
        const i = h('input', { type: f.type || 'text', value: f.value || '', placeholder: f.placeholder || '', autocomplete: 'off', spellcheck: 'false' });
        inputs[f.name] = i;
        return h('div', { class: 'field' }, f.label && h('label', {}, f.label), i);
      }),
      h('div', { class: 'btns' }, buttons.map((b) => h('button', { class: 'btn ' + (b.kind || ''), onclick: () => done(collect(b.value)) }, b.label))),
    );
    const primary = buttons.find((b) => b.kind === 'primary' || b.kind === 'danger') || buttons[buttons.length - 1];
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(collect(cancelValue)); }
      else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); done(collect(primary.value)); }
    };
    document.addEventListener('keydown', onKey, true);
    ov = overlay(box, () => done(collect(cancelValue)));
    setTimeout(() => {
      const first = Object.values(inputs)[0];
      if (first) {
        first.focus();
        const v = first.value; const dot = v.lastIndexOf('.');
        if (fields[0].selectBase && dot > 0) first.setSelectionRange(0, dot); else first.select();
      } else box.querySelector('.btn.primary, .btn.danger')?.focus();
    }, 0);
  });
}

export async function promptText(title, value = '', opts = {}) {
  const r = await modal({ title, message: opts.message, fields: [{ name: 'v', value, placeholder: opts.placeholder, selectBase: opts.selectBase }], buttons: [{ label: 'Cancel', value: null }, { label: opts.ok || 'OK', value: true, kind: 'primary' }] });
  if (!r || r.button !== true) return null;
  return r.values.v.trim() || null;
}

export function confirmBox(title, message, okLabel = 'OK', danger = false) {
  return modal({ title, message, buttons: [{ label: 'Cancel', value: false }, { label: okLabel, value: true, kind: danger ? 'danger' : 'primary' }], cancelValue: false });
}

// ---------- context menu ----------
let ctxEl;
export function contextMenu(x, y, items) {
  closeContext();
  ctxEl = h('div', { class: 'ctx' }, items.map((it) => it === '-' ? h('div', { class: 'ctx-sep' }) :
    h('div', { class: 'ctx-item' + (it.danger ? ' danger' : ''), onclick: () => { closeContext(); it.action(); } }, h('span', {}, it.label), it.hint && h('span', { class: 'muted' }, it.hint))));
  document.body.append(ctxEl);
  const r = ctxEl.getBoundingClientRect();
  ctxEl.style.left = Math.min(x, innerWidth - r.width - 6) + 'px';
  ctxEl.style.top = Math.min(y, innerHeight - r.height - 6) + 'px';
  setTimeout(() => {
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', escClose, true);
  }, 0);
}
function outside(e) { if (ctxEl && !ctxEl.contains(e.target)) closeContext(); }
function escClose(e) { if (e.key === 'Escape') closeContext(); }
export function closeContext() {
  if (ctxEl) { ctxEl.remove(); ctxEl = null; }
  document.removeEventListener('mousedown', outside, true);
  document.removeEventListener('keydown', escClose, true);
}

// ---------- storage (never throws) ----------
export const store = {
  get(k, d = null) { try { const v = localStorage.getItem('skyfold:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('skyfold:' + k, JSON.stringify(v)); } catch {} },
};

// ---------- splitter ----------
export function makeSplitter(el, { axis, get, set, min, max, onEnd }) {
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const start = axis === 'x' ? e.clientX : e.clientY;
    const base = get();
    el.classList.add('drag');
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    const move = (ev) => {
      const d = (axis === 'x' ? ev.clientX : ev.clientY) - start;
      set(Math.max(min(), Math.min(max(), base + (axis === 'x' ? d : -d))));
    };
    const up = () => {
      el.classList.remove('drag');
      document.body.style.cursor = '';
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      onEnd && onEnd();
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
}

export function basename(p) { const i = p.replace(/\/+$/, '').lastIndexOf('/'); return i < 0 ? p : p.slice(i + 1) || '/'; }
export function dirname(p) { const i = p.replace(/\/+$/, '').lastIndexOf('/'); return i <= 0 ? '/' : p.slice(0, i); }
export function join(a, b) { return (a.endsWith('/') ? a : a + '/') + b; }
export function relTo(root, p) { if (p === root) return ''; const r = root.endsWith('/') ? root : root + '/'; return p.startsWith(r) ? p.slice(r.length) : p; }
export function esc(s) { return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// Clipboard copy that works in the native WebKit window as well as browsers.
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.append(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}

export function fmtSize(n) {
  if (n == null || n < 0) return '';
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)).replace(/\.?0+$/, '') + ' ' + u[i];
}
