import { EditorView, basicSetup } from 'codemirror';
import { EditorState, Compartment } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { indentUnit, LanguageDescription } from '@codemirror/language';
import { oneDark } from '@codemirror/theme-one-dark';
import { languages } from '@codemirror/language-data';
import { h, icons, fmtSize, fileIcon, toast, modal, promptText, confirmBox, contextMenu, store, makeSplitter, basename, dirname, join, relTo, esc, mod, copyText, notify, notifications, setToastHandler } from './ui.js';
import { api, reportDirty, getHosts, appInfo } from './api.js';
import { connectFlow, addRecent } from './connect.js';
import { TerminalPanel } from './terminal.js';
import { createScm } from './scm.js';
import { MergeView } from '@codemirror/merge';
import { hostKey, getHostSettings, setHostSettings, claudeCommand, claudeBase, editHostSettings } from './settings.js';
import { createChat } from './chat.js';

const langComp = new Compartment();
const indentComp = new Compartment();
const wrapComp = new Compartment();

const editorTheme = EditorView.theme({
  '&': { backgroundColor: '#0f0f10' },
  '.cm-gutters': { backgroundColor: '#0f0f10', borderRight: 'none', color: '#55585f' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#c8cad0' },
  '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,0.035)' },
  '.cm-content': { paddingBottom: '40vh' },
  '.cm-panels': { backgroundColor: '#2b2d30' },
  '.cm-panels input, .cm-panels button': { fontFamily: 'inherit' },
}, { dark: true });

function detectIndent(text) {
  let tabs = 0, spaces = 0; const widths = {};
  const lines = text.split('\n', 2000);
  for (const l of lines) {
    if (l.startsWith('\t')) tabs++;
    else { const m = /^( +)\S/.exec(l); if (m) { spaces++; const w = m[1].length; if (w <= 8) widths[w] = (widths[w] || 0) + 1; } }
  }
  if (tabs > spaces) return '\t';
  if (!spaces) return null;
  const w = [2, 4, 8].find((x) => (widths[x] || 0) > 0 && Object.keys(widths).every((k) => k % x === 0 || (widths[k] || 0) < (widths[x] || 0) / 4)) || 4;
  return ' '.repeat(w);
}

// --- fuzzy match for quick open ---
function fuzzy(q, s) {
  const ql = q.toLowerCase(), sl = s.toLowerCase();
  let si = 0, score = 0, prev = -2; const idx = [];
  const baseStart = sl.lastIndexOf('/') + 1;
  for (let qi = 0; qi < ql.length; qi++) {
    const c = ql[qi];
    if (c === ' ') continue;
    const f = sl.indexOf(c, si);
    if (f < 0) return null;
    let sc = 1;
    if (f === prev + 1) sc += 5;
    if (f === 0 || '/._-'.includes(sl[f - 1])) sc += 4;
    if (f >= baseStart) sc += 2;
    score += sc; idx.push(f); prev = f; si = f + 1;
  }
  score -= s.length * 0.02;
  if (sl.slice(baseStart).startsWith(ql)) score += 20;
  return { score, idx };
}
function hl(s, idx, offset) {
  let out = '';
  const set = new Set(idx);
  for (let i = 0; i < s.length; i++) out += set.has(i + offset) ? `<b>${esc(s[i])}</b>` : esc(s[i]);
  return out;
}

export function openWorkspace(rootEl, session, onExit, onSwitch) {
  const S = {
    conn: session.conn,
    req: session.req,
    root: store.get('root:' + session.conn.label, null) || session.conn.home,
    tabs: [],
    active: null,
    down: false,
    expanded: new Set(store.get('expanded:' + session.conn.label, [])),
    fileCache: null,
    hk: hostKey(session.req),
    forwards: [], // specs currently wanted (re-applied after reconnect)
    fs: store.get('fs', 13),
    wrap: store.get('wrap', false),
  };
  const settings = () => getHostSettings(S.hk);
  const cleanups = [];
  rootEl.innerHTML = '';

  // ---------------- layout ----------------
  //            [ ● user@server  │  📁 folder ]          <- top bar (click to switch)
  // [files] | [ editor (while files are open) ]
  //           [ Claude/terminal │ conversations·settings ]
  //  [ ◆ Claudia vX │ status …                                   🔔 ]   <- bottom bar
  const treeEl = h('div', { class: 'tree' });
  // Explorer view = VS Code-style stacked sections: the root folder (tree) and the system summary
  let showSizes = store.get('showSizes', false);
  const rootChev = h('span', { class: 'chev open', html: icons.chevRight });
  const rootName = h('span', { class: 'sec-name' });
  const rootSize = h('span', { class: 'sec-size' });
  const rootSec = h('div', { class: 'sb-sec root-sec' },
    h('div', { class: 'sec-head', onclick: () => toggleSec(rootSec, 'secRoot') }, rootChev, rootName, rootSize),
    h('div', { class: 'sec-body' }, treeEl));
  const sysBody = h('div', { class: 'sys' });
  const sysSec = h('div', { class: 'sb-sec sys-sec' },
    h('div', { class: 'sec-head', onclick: () => toggleSec(sysSec, 'secSys') },
      h('span', { class: 'chev open', html: icons.chevRight }), h('span', { class: 'sec-name' }, 'System'),
      h('button', { class: 'icon-btn sec-btn', title: 'Refresh', html: icons.refresh, onclick: (e) => { e.stopPropagation(); loadSys(); } })),
    h('div', { class: 'sec-body' }, sysBody));
  const secSplit = h('div', { class: 'sec-split' });
  const explView = h('div', { class: 'files-view' }, rootSec, secSplit, sysSec);
  function toggleSec(sec, key, open = sec.classList.contains('closed')) {
    sec.classList.toggle('closed', !open);
    sec.querySelector('.sec-head .chev').classList.toggle('open', open);
    store.set(key, open);
    if (sec === sysSec && open) loadSys();
  }
  makeSplitter(secSplit, { axis: 'y', get: () => sysSec.offsetHeight, set: (v) => explView.style.setProperty('--sysh', v + 'px'), min: () => 60, max: () => explView.clientHeight - 80, onEnd: () => store.set('sysh', sysSec.offsetHeight) });
  if (store.get('sysh')) explView.style.setProperty('--sysh', store.get('sysh') + 'px');
  const sbBody = h('div', { class: 'sb-body' }, explView);
  const titleEl = h('div', { class: 'title', title: '' });
  const sbActions = [
    { label: 'New File…', icon: 'newFile', action: () => newFile(S.root) },
    { label: 'New Folder…', icon: 'newFolder', action: () => newFolder(S.root) },
    { label: 'Refresh', icon: 'refresh', action: () => refreshDir(S.root) },
    { label: 'Collapse All', icon: 'collapse', action: () => collapseAll() },
    { label: 'Show Sizes', icon: 'sizes', action: () => setShowSizes(!showSizes), toggle: true },
  ];
  const sbIcons = h('div', { class: 'sb-icons' }, sbActions.map((a) => h('button', { class: 'icon-btn' + (a.toggle ? ' size-toggle' : ''), title: a.label.replace('…', ''), html: icons[a.icon], onclick: a.action })));
  const sbMore = h('button', { class: 'icon-btn sb-more', title: 'More actions', onclick: (e) => { const r = e.currentTarget.getBoundingClientRect(); contextMenu(r.left, r.bottom + 4, sbActions); } }, '⋯');
  const sbCollapse = h('button', { class: 'icon-btn', title: 'Hide Explorer (⌘B)', html: icons.sidebar, onclick: () => toggleSidebar(false) });
  const sbExpand = h('button', { class: 'sb-expand', title: 'Show Explorer (⌘B)', html: icons.files, onclick: () => toggleSidebar(true) });
  const vtFiles = h('button', { class: 'vt', title: 'Explorer', html: icons.files, onclick: () => showSbView('files') });
  const scmBadge = h('span', { class: 'vt-badge', style: { display: 'none' } });
  const vtScm = h('button', { class: 'vt', title: 'Source Control', onclick: () => showSbView('scm') }, h('span', { html: icons.scm, style: { display: 'inline-flex' } }), scmBadge);
  const sidebar = h('div', { class: 'sidebar card' }, h('div', { class: 'sb-head' }, titleEl, sbIcons, sbMore, sbCollapse), sbBody, h('div', { class: 'sb-foot' }, h('div', { class: 'vtabs' }, vtFiles, vtScm)), sbExpand);
  const scm = createScm({
    call: (op, body) => call(op, body), root: () => S.root, openFile: (p) => openFile(p), openDiff: (info) => openDiff(info), flash: (m) => flash(m),
    onCount: (n) => { scmBadge.textContent = n > 99 ? '99+' : n; scmBadge.style.display = n ? '' : 'none'; },
  });
  let sbView = store.get('sbView', 'files');
  function showSbView(v) {
    sbView = v;
    store.set('sbView', v);
    vtFiles.classList.toggle('on', v === 'files');
    vtScm.classList.toggle('on', v === 'scm');
    sidebar.classList.toggle('view-scm', v === 'scm');
    titleEl.textContent = v === 'scm' ? 'Source Control' : 'Explorer';
    sbBody.innerHTML = '';
    sbBody.append(v === 'scm' ? scm.el : explView);
    if (v === 'scm') scm.refresh();
    if (sidebar.classList.contains('collapsed')) toggleSidebar(true);
  }
  if (store.get('secRoot', true) === false) toggleSec(rootSec, 'secRoot', false);
  if (store.get('secSys', true) === false) toggleSec(sysSec, 'secSys', false);

  // ---- sizes in the tree (optional) ----
  const dirSizeCache = new Map(); // dir -> {at, sizes, total, partial}
  function setShowSizes(on) {
    showSizes = on;
    store.set('showSizes', on);
    sidebar.classList.toggle('show-sizes', on);
    sbIcons.querySelector('.size-toggle')?.classList.toggle('on', on);
    sbActions.find((a) => a.toggle).label = on ? 'Hide Sizes' : 'Show Sizes';
    if (on) { dirSizeCache.clear(); for (const d of [S.root, ...[...nodes.values()].filter((n) => n.open).map((n) => n.path)]) fillSizes(d); }
  }
  async function fillSizes(dir) {
    if (!showSizes) return;
    const kidsOf = (d) => [...nodes.values()].filter((n) => n.e.dir && dirname(n.path) === d);
    let c = dirSizeCache.get(dir);
    if (!c || Date.now() - c.at > 120000) {
      for (const n of kidsOf(dir)) if (n.sz && !n.sz.dataset.sz) n.sz.dataset.sz = '…';
      if (dir === S.root) rootSize.textContent = '…';
      try { c = { at: Date.now(), ...(await call('dir_sizes', { path: dir })) }; } catch { c = { at: Date.now(), sizes: {}, total: -1 }; }
      dirSizeCache.set(dir, c);
    }
    for (const n of kidsOf(dir)) if (n.sz) { const v = c.sizes[basename(n.path)]; n.sz.dataset.sz = v != null ? fmtSize(v) : ''; }
    if (dir === S.root) rootSize.textContent = c.total >= 0 ? fmtSize(c.total) + (c.partial ? '+' : '') : '';
  }

  // ---- system summary (disks, memory, load) ----
  const bar = (used, size) => {
    const pct = size ? Math.round((used / size) * 100) : 0;
    return h('div', { class: 'sys-bar' + (pct >= 90 ? ' crit' : pct >= 75 ? ' warn' : '') }, h('div', { class: 'sys-fill', style: { width: pct + '%' } }));
  };
  let sysTimer = null;
  async function loadSys() {
    if (!S.conn || sysSec.classList.contains('closed')) return;
    let r;
    try { r = await call('sysinfo', { path: S.root }); } catch (e) { sysBody.innerHTML = ''; sysBody.append(h('div', { class: 'side-note' }, e.message)); return; }
    sysBody.innerHTML = '';
    for (const d of r.disks || []) {
      const pct = d.size ? Math.round((d.used / d.size) * 100) : 0;
      sysBody.append(h('div', { class: 'sys-item' + (d.here ? ' here' : ''), title: `${d.fs}\nMounted on ${d.mount}\n${fmtSize(d.used)} used · ${fmtSize(d.avail)} free · ${fmtSize(d.size)} total` + (d.here ? '\n(current folder is on this disk)' : '') },
        h('div', { class: 'sys-row' }, h('span', { class: 'sys-ico', html: icons.server }), h('span', { class: 'sys-name' }, d.mount), h('span', { class: 'sys-val' }, `${fmtSize(d.used)} / ${fmtSize(d.size)}`), h('span', { class: 'sys-pct' }, pct + '%')),
        bar(d.used, d.size)));
    }
    if (r.mem) {
      const pct = Math.round((r.mem.used / r.mem.total) * 100);
      sysBody.append(h('div', { class: 'sys-item', title: 'Memory in use (excluding cache)' },
        h('div', { class: 'sys-row' }, h('span', { class: 'sys-ico', html: icons.sizes }), h('span', { class: 'sys-name' }, 'Memory'), h('span', { class: 'sys-val' }, `${fmtSize(r.mem.used)} / ${fmtSize(r.mem.total)}`), h('span', { class: 'sys-pct' }, pct + '%')),
        bar(r.mem.used, r.mem.total)));
    }
    if (r.load) sysBody.append(h('div', { class: 'sys-foot', title: r.os || '' }, `Load ${r.load.join(' · ')}` + (r.ncpu ? ` · ${r.ncpu} CPU` : '')));
    if (!sysBody.childElementCount) sysBody.append(h('div', { class: 'side-note' }, 'No information available.'));
  }

  const sbRO = new ResizeObserver(() => sidebar.classList.toggle('narrow', sidebar.offsetWidth < 230));
  sbRO.observe(sidebar);
  cleanups.push(() => sbRO.disconnect());

  const vsplit = h('div', { class: 'splitter-v' });
  const tabsEl = h('div', { class: 'tabs' });
  const editorWrap = h('div', { class: 'editor-wrap' });
  const placeholder = h('div', { class: 'placeholder' });
  const editorPane = h('div', { class: 'editor-pane card' }, tabsEl, editorWrap);
  const diffHost = h('div', { class: 'diff-host', style: { display: 'none' } });
  const banner = h('div', { class: 'banner', style: { display: 'none' } });
  const rcChip = h('button', { class: 'rc-chip', style: { display: 'none' }, title: 'Open this Remote Control session on claude.ai or in the Claude app' }, 'Open on web/app ↗');
  const term = new TerminalPanel({ connId: () => S.conn.id, root: () => S.root,
    onActivate: () => { showPorts(false); updateRcChip(); }, onAllClosed: () => renderTermEmpty(), onRcUrl: () => updateRcChip(),
    onSplit: (side, from) => (from && from.isChat ? openClaude('new', null, { split: side, ui: 'chat' }) : openTerminal((from && from.cwd) || S.root, { split: side })) });
  const portsCount = h('span', { class: 'cnt-badge', style: { display: 'none' } });
  const portsTab = h('button', { class: 'icon-btn ports-tab', title: 'Port forwarding', onclick: () => showPorts(!portsTab.classList.contains('on')) }, h('span', { html: icons.ports, style: { display: 'inline-flex' } }), portsCount);
  const portsPane = h('div', { class: 'ports-pane', style: { display: 'none' } });
  const termEmpty = h('div', { class: 'term-empty', style: { display: 'none' } });
  const convoPane = h('div', { class: 'convo-pane' });
  const csplit = h('div', { class: 'splitter-v inner' });
  const sideBtn = h('button', { class: 'icon-btn', title: 'Conversations', html: icons.chat, onclick: () => openSide('chats') });
  const gearBtn = h('button', { class: 'icon-btn', title: 'Claude settings (CLAUDE.md, memory, settings.json …)', html: icons.gear, onclick: () => openSide('files') });
  const panel = h('div', { class: 'panel card' },
    h('div', { class: 'panel-head' },
      term.tabsEl,
      h('span', { class: 'sp' }),
      rcChip,
      h('div', { class: 'btn-group', title: 'Claude' },
        h('button', { class: 'icon-btn claude-btn', title: 'New Claude conversation (⌘⇧K)', html: icons.claude, onclick: () => openClaude('new') }),
        sideBtn, gearBtn),
      h('span', { class: 'head-sep' }),
      h('div', { class: 'btn-group plain' },
        h('button', { class: 'icon-btn', title: 'New terminal', html: icons.plus, onclick: () => openTerminal(S.root) }),
        h('button', { class: 'icon-btn split-btn', title: 'Split (side by side)', html: icons.split, onclick: (e) => splitMenu(e) }),
        portsTab),
    ),
    h('div', { class: 'panel-body' }, h('div', { class: 'pmain' }, term.body, portsPane, termEmpty), csplit, convoPane),
  );
  const hsplit = h('div', { class: 'splitter-h' });
  const main = h('div', { class: 'main' }, banner, editorPane, hsplit, panel);

  // ---- top bar: connection + folder, both clickable ----
  const tbHost = h('button', { class: 'tb-part tb-host', title: 'Switch server / disconnect', onclick: (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    contextMenu(r.left, r.bottom + 6, [
      { label: 'Switch Server…', action: () => switchConnDialog() },
      { label: 'Reconnect', action: () => reconnect() },
      '-',
      { label: 'Disconnect', danger: true, action: () => disconnect() },
    ]);
  } });
  const tbFolder = h('button', { class: 'tb-part tb-folder', title: 'Change root folder', onclick: () => folderDialog() });
  const topbar = h('div', { class: 'topbar' }, h('div', { class: 'cmd-center' }, tbHost, h('span', { class: 'tb-div' }), tbFolder));
  function prettyPath(p) {
    const home = S.conn.home;
    return p === home ? '~' : p.startsWith(home + '/') ? '~/' + p.slice(home.length + 1) : p;
  }
  function updateTopbar() {
    tbHost.innerHTML = '';
    tbHost.append(h('span', { class: 'tb-ico', html: icons.server }), h('span', { class: 'dot' }), h('span', { class: 'tb-text' }, S.conn.label), h('span', { class: 'tb-caret', html: icons.chevDown }));
    tbFolder.innerHTML = '';
    tbFolder.append(h('span', { class: 'tb-ico', html: icons.folder }), h('span', { class: 'tb-text path' }, prettyPath(S.root)), h('span', { class: 'tb-caret', html: icons.chevDown }));
    document.title = `${S.conn.label} — ${S.root}`;
  }

  const sMsg = h('div', { class: 'flash-msg' });
  // ---- notification history popover ----
  let notesPop = null;
  let notesAuto = false; // opened by itself for a new notification (closes again on its own)
  let notesHover = false;
  let peekTimer = null;
  const kindIcon = { error: icons.error, warning: icons.warning, success: icons.pass, info: icons.info };
  function timeAgo(t) {
    const d = (Date.now() - t) / 1000;
    if (d < 60) return 'just now';
    if (d < 3600) return `${Math.floor(d / 60)}m ago`;
    return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function renderBell() {
    const n = notifications.unread();
    bellBadge.textContent = n > 99 ? '99+' : n;
    bellBadge.style.display = n && !notesPop ? '' : 'none';
    bellBtn.querySelector('.bell-ico').innerHTML = n && !notesPop ? icons.bellDot : icons.bell;
    bellBtn.classList.toggle('on', !!notesPop);
    if (notesPop) renderNotes();
  }
  function renderNotes() {
    const list = notesPop.querySelector('.notes-list');
    list.innerHTML = '';
    const items = notifications.list();
    if (!items.length) { list.append(h('div', { class: 'notes-empty' }, 'No new notifications')); return; }
    for (const n of items) {
      list.append(h('div', { class: 'note ' + n.kind },
        h('span', { class: 'note-ico', html: kindIcon[n.kind] || icons.info }),
        h('div', { class: 'note-msg' }, n.msg),
        h('span', { class: 'note-time' }, timeAgo(n.time))));
    }
  }
  function toggleNotes(open = !notesPop, { auto = false } = {}) {
    if (!open) {
      clearTimeout(peekTimer);
      notesAuto = false; notesHover = false;
      notesPop?.remove(); notesPop = null;
      document.removeEventListener('mousedown', notesOutside, true);
      document.removeEventListener('keydown', notesEsc, true);
      renderBell();
      return;
    }
    notesPop = h('div', { class: 'notes-pop' },
      h('div', { class: 'notes-head' }, h('span', { class: 'notes-title' }, 'Notifications'), h('span', { class: 'sp' }),
        h('button', { class: 'icon-btn', title: 'Clear all', html: icons.clearAll, onclick: () => notifications.clear() }),
        h('button', { class: 'icon-btn', title: 'Close', html: icons.chevDown, onclick: () => toggleNotes(false) })),
      h('div', { class: 'notes-list' }));
    notesAuto = auto;
    notesPop.classList.toggle('peek', auto);
    notesPop.addEventListener('mouseenter', () => { notesHover = true; clearTimeout(peekTimer); });
    notesPop.addEventListener('mouseleave', () => { notesHover = false; if (notesAuto) schedulePeekClose(2000); });
    document.querySelectorAll('.toasts .toast').forEach((t) => t.remove());
    document.body.append(notesPop);
    notifications.markRead();
    renderBell();
    setTimeout(() => {
      document.addEventListener('mousedown', notesOutside, true);
      document.addEventListener('keydown', notesEsc, true);
    }, 0);
  }
  function schedulePeekClose(ms) {
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => { if (notesAuto && !notesHover) toggleNotes(false); }, ms);
  }
  // a new notification: slide the bell panel up for a moment instead of a separate popup
  function peekNotes(kind) {
    if (notesPop && !notesAuto) return; // already open on purpose: the list just updates
    if (!notesPop) toggleNotes(true, { auto: true });
    else { notifications.markRead(); }
    schedulePeekClose(kind === 'error' ? 6000 : 3500);
  }
  cleanups.push(setToastHandler((kind) => peekNotes(kind)));

  function notesOutside(e) { if (notesPop && !notesPop.contains(e.target) && !bellBtn.contains(e.target)) toggleNotes(false); }
  function notesEsc(e) { if (e.key === 'Escape') toggleNotes(false); }
  cleanups.push(notifications.subscribe(() => { if (notesPop) notifications.list().forEach((n) => (n.read = true)); renderBell(); }));
  cleanups.push(() => toggleNotes(false));

  // kept for internal bookkeeping (not shown)
  const sCursor = h('span'), sLang = h('span'), sFs = h('span');
  const sWrap = h('span', { class: S.wrap ? 'on' : '' });

  // ---- slim bottom bar: status text on the left, notification bell on the right ----
  const bellBadge = h('span', { class: 'bell-badge', style: { display: 'none' } });
  const bellBtn = h('button', { class: 'bell-btn', title: 'Notifications', onclick: () => { if (notesPop && notesAuto) { notesAuto = false; clearTimeout(peekTimer); renderBell(); } else toggleNotes(); } }, h('span', { class: 'bell-ico', html: icons.bell }), bellBadge);
  const bbVer = h('span', { class: 'bb-ver' });
  appInfo().then((i) => { if (i.version) bbVer.textContent = 'v' + i.version; });
  const brand = h('div', { class: 'bb-brand', title: 'Claudia' }, h('span', { class: 'bb-logo', html: icons.diamond }), h('span', { class: 'bb-name' }, 'Claudia'), bbVer);
  const statusbar = h('div', { class: 'bottombar' }, brand, h('span', { class: 'bb-sep' }), sMsg, h('span', { class: 'sp' }), bellBtn);
  const wsEl = h('div', { class: 'ws' }, topbar, h('div', { class: 'ws-body' }, sidebar, vsplit, main), statusbar);
  rootEl.append(wsEl);

  wsEl.style.setProperty('--sbw', store.get('sbw', 250) + 'px');
  wsEl.style.setProperty('--cw', store.get('cw', 300) + 'px');
  makeSplitter(vsplit, { axis: 'x', get: () => sidebar.offsetWidth, set: (v) => wsEl.style.setProperty('--sbw', v + 'px'), min: () => 150, max: () => innerWidth * 0.5, onEnd: () => { store.set('sbw', sidebar.offsetWidth); term.fitActive(); } });
  // conversations split inside the Claude panel: dragging left makes it wider
  makeSplitter(csplit, { axis: 'x', get: () => -convoPane.offsetWidth, set: (v) => { wsEl.style.setProperty('--cw', -v + 'px'); term.fitActive(); }, min: () => -panel.offsetWidth * 0.6, max: () => -200, onEnd: () => { store.set('cw', convoPane.offsetWidth); term.fitActive(); } });
  // editor/terminal split: remembered as a fraction of the height
  makeSplitter(hsplit, { axis: 'y', get: () => panel.offsetHeight, set: (v) => { wsEl.style.setProperty('--ph', v + 'px'); term.fitActive(); }, min: () => 120, max: () => main.clientHeight - 120, onEnd: () => store.set('phFrac', panel.offsetHeight / main.clientHeight) });

  // the conversations split hides itself when the Claude panel gets too narrow
  const panelRO = new ResizeObserver(() => {
    const narrow = panel.offsetWidth < 640;
    if (narrow !== panel.classList.contains('narrow')) {
      panel.classList.toggle('narrow', narrow);
      panel.classList.remove('overlay-on'); // narrow: the side pane floats over the terminal only when asked for
      markSideBtns();
    }
    term.fitActive();
  });
  panelRO.observe(panel);
  cleanups.push(() => panelRO.disconnect());

  // Claude/terminal fills the window unless files are open (or forced big with ⌘⇧M)
  let forceBig = false;
  let termHidden = false;
  function updateLayout() {
    const showTerm = !termHidden;
    const showEditor = !showTerm || (S.tabs.length > 0 && !forceBig);
    editorPane.style.display = showEditor ? '' : 'none';
    panel.style.display = showTerm ? '' : 'none';
    hsplit.style.display = showEditor && showTerm ? '' : 'none';
    panel.classList.toggle('fill', !showEditor);
    if (showEditor && showTerm) wsEl.style.setProperty('--ph', Math.round(main.clientHeight * store.get('phFrac', 0.5)) + 'px');
    renderPlaceholder();
    requestAnimationFrame(() => term.fitActive());
  }
  function toggleMax(on = !forceBig) {
    forceBig = on;
    if (on) termHidden = false;
    updateLayout();
    if (on || !S.tabs.length) term.focus(); else if (S.active?.kind === 'text') view.focus();
  }
  function toggleTerm(show = termHidden) {
    termHidden = !show;
    if (show) forceBig = false;
    updateLayout();
    if (show) term.focus(); else if (S.active?.kind === 'text') view.focus();
  }
  function toggleSidebar(show = sidebar.classList.contains('collapsed')) {
    sidebar.classList.toggle('collapsed', !show);
    vsplit.style.display = show ? '' : 'none';
    store.set('sidebarOpen', show);
    term.fitActive();
  }
  function updateRcChip() {
    const t = term.active;
    rcChip.style.display = t && t.rcUrl ? '' : 'none';
    rcChip.onclick = () => t && t.rcUrl && window.open(t.rcUrl, '_blank');
  }

  // ---------------- editor ----------------
  let dirtyTimer = null;
  const view = new EditorView({ parent: editorWrap });
  const previewHost = h('div', { class: 'preview-host', style: { display: 'none' } });
  editorWrap.append(placeholder, diffHost, previewHost);
  const updateListener = EditorView.updateListener.of((u) => {
    const t = S.active;
    if (!t || t.kind !== 'text') return;
    if (u.docChanged) {
      clearTimeout(dirtyTimer);
      dirtyTimer = setTimeout(() => setDirty(t, !view.state.doc.eq(t.saved)), 120);
      if (!t.dirty) setDirty(t, true);
    }
    if (u.selectionSet || u.docChanged) updateCursor();
  });

  function makeState(doc, tab) {
    const ind = detectIndent(doc);
    return EditorState.create({
      doc,
      extensions: [
        basicSetup,
        keymap.of([indentWithTab]),
        oneDark,
        editorTheme,
        langComp.of([]),
        indentComp.of(ind ? [indentUnit.of(ind), EditorState.tabSize.of(ind === '\t' ? 4 : ind.length)] : []),
        wrapComp.of(S.wrap ? EditorView.lineWrapping : []),
        updateListener,
      ],
    });
  }

  function loadLanguage(tab) {
    const desc = LanguageDescription.matchFilename(languages, basename(tab.path));
    if (!desc) { tab.lang = 'Plain Text'; updateCursor(); return; }
    tab.lang = desc.name;
    updateCursor();
    desc.load().then((support) => {
      if (!S.tabs.includes(tab)) return;
      const effects = langComp.reconfigure(support);
      if (S.active === tab) view.dispatch({ effects });
      else tab.state = tab.state.update({ effects }).state;
    }).catch(() => {});
  }

  function setDirty(t, d) {
    if (t.dirty === d) return;
    t.dirty = d;
    t.tabEl && t.tabEl.classList.toggle('dirty', d);
    reportDirty(S.tabs.filter((x) => x.dirty).length);
  }

  function updateCursor() {
    const t = S.active;
    if (!t || t.kind !== 'text') { sCursor.textContent = ''; sLang.textContent = ''; return; }
    const st = view.state;
    const pos = st.selection.main.head;
    const line = st.doc.lineAt(pos);
    const selLen = st.selection.ranges.reduce((a, r) => a + r.to - r.from, 0);
    sCursor.textContent = `Ln ${line.number}, Col ${pos - line.from + 1}${selLen ? ` (${selLen} selected)` : ''}`;
    const iu = st.facet(indentUnit);
    sLang.textContent = t.lang || '';
  }

  function renderPlaceholder() {
    const t = S.active;
    diffHost.style.display = t && t.kind === 'diff' ? '' : 'none';
    const isPrev = t && (t.kind === 'image' || t.kind === 'pdf');
    previewHost.style.display = isPrev ? '' : 'none';
    for (const x of S.tabs) if (x.kind === 'diff' || x.kind === 'image' || x.kind === 'pdf') x.el.style.display = x === t ? '' : 'none';
    if (t && (t.kind === 'diff' || isPrev)) { placeholder.style.display = 'none'; return; }
    placeholder.innerHTML = '';
    if (t && t.kind === 'text') { placeholder.style.display = 'none'; return; }
    placeholder.style.display = '';
    if (t && t.kind === 'binary') {
      placeholder.append(h('div', {}, 'This is a binary file and can\'t be opened in the editor'), h('div', { class: 'mono' }, t.path));
      return;
    }
    if (t && t.kind === 'large') {
      placeholder.append(h('div', {}, `File is too large (${(t.size / 1048576).toFixed(1)} MB, max 10 MB)`), h('div', {}, 'Try opening it with less or vim in the terminal.'));
      return;
    }
    placeholder.append(
      h('div', { style: { fontSize: '15px', color: 'var(--fg2)' } }, S.conn.label),
      h('div', { class: 'ph-keys' },
        h('span', {}, 'Quick Open'), h('span', {}, h('kbd', {}, mod + 'P')),
        h('span', {}, 'Search in Files'), h('span', {}, h('kbd', {}, mod + '⇧F')),
        h('span', {}, 'Save'), h('span', {}, h('kbd', {}, mod + 'S')),
        h('span', {}, 'Close File Tab'), h('span', {}, h('kbd', {}, mod + 'W')),
        h('span', {}, 'Toggle Terminal'), h('span', {}, h('kbd', {}, 'Ctrl+`')),
        h('span', {}, 'Maximize Terminal'), h('span', {}, h('kbd', {}, mod + '⇧M')),
        h('span', {}, 'New Claude Conversation'), h('span', {}, h('kbd', {}, mod + '⇧K')),
        h('span', {}, 'Toggle Explorer'), h('span', {}, h('kbd', {}, mod + 'B')),
        h('span', {}, 'Find / Replace'), h('span', {}, h('kbd', {}, mod + 'F')),
      ),
    );
  }

  function renderTabs() {
    tabsEl.innerHTML = '';
    for (const t of S.tabs) {
      const dupe = S.tabs.some((o) => o !== t && basename(o.path) === basename(t.path));
      const label = t.label || basename(t.path) + (dupe ? ` — ${basename(dirname(t.path))}` : '');
      t.tabEl = h('div', { class: 'tab' + (t === S.active ? ' on' : '') + (t.dirty ? ' dirty' : ''), title: t.path,
        onclick: () => activate(t),
        onauxclick: (e) => { if (e.button === 1) closeTab(t); },
      },
        h('span', { class: 'ico', html: t.kind === 'diff' ? icons.diff : fileIcon(t.path), style: { width: '14px', height: '14px', display: 'inline-flex' } }),
        h('span', { class: 'tn' }, label),
        h('span', { class: 'tx', title: 'Close (⌘W)', onclick: (e) => { e.stopPropagation(); closeTab(t); } }, h('span', {}, '×')));
      tabsEl.append(t.tabEl);
    }
    S.active?.tabEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateLayout();
  }

  function activate(t, { focus = true } = {}) {
    const prev = S.active;
    if (prev && prev.kind === 'text' && prev !== t) { prev.state = view.state; prev.scroll = view.scrollDOM.scrollTop; }
    S.active = t;
    if (t && t.kind === 'text' && prev !== t) {
      view.setState(t.state);
      requestAnimationFrame(() => { view.scrollDOM.scrollTop = t.scroll || 0; });
    }
    renderTabs();
    renderPlaceholder();
    updateCursor();
    markActiveRow();
    if (t && t.kind === 'text' && focus) view.focus();
  }

  // images and PDFs open as a preview instead of in the editor
  const PREVIEW = /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif|tiff?|heic|pdf)$/i;
  const rawUrl = (t) => `/api/raw?id=${encodeURIComponent(S.conn.id)}&path=${encodeURIComponent(t.path)}&v=${t.mtime || 0}`;

  function buildPreview(t) {
    const info = h('span', { class: 'pv-info' }, fmtSize(t.size));
    const bar = h('div', { class: 'pv-bar' }, h('span', { class: 'pv-name', title: t.path }, basename(t.path)), info, h('span', { class: 'sp' }));
    t.el = h('div', { class: 'preview ' + t.kind });
    t.reload = () => { t.el.querySelector('.pv-frame') && (t.el.querySelector('.pv-frame').src = rawUrl(t)); };
    if (t.kind === 'pdf') {
      bar.append(h('button', { class: 'icon-btn', title: 'Reload', html: icons.refresh, onclick: async () => { try { const st = await call('stat', { path: t.path }); t.mtime = st.mtime; t.size = st.size; } catch {} t.reload(); } }));
      t.el.append(bar, h('iframe', { class: 'pv-frame', src: rawUrl(t), title: basename(t.path) }));
    } else {
      const img = h('img', { class: 'pv-frame', src: rawUrl(t), alt: basename(t.path), draggable: 'false' });
      const stage = h('div', { class: 'pv-stage fit' }, img);
      let zoom = 0; // 0 = fit
      const zl = h('span', { class: 'pv-zoom' }, 'Fit');
      const setZoom = (z) => {
        zoom = z;
        stage.classList.toggle('fit', !z);
        img.style.width = z ? Math.round(img.naturalWidth * z) + 'px' : '';
        zl.textContent = z ? Math.round(z * 100) + '%' : 'Fit';
      };
      img.addEventListener('load', () => { info.textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${fmtSize(t.size)}`; if (zoom) setZoom(zoom); });
      img.addEventListener('error', () => { stage.innerHTML = ''; stage.append(h('div', { class: 'side-note' }, 'This image can\'t be shown (unsupported format or unreadable file).')); });
      img.addEventListener('click', () => setZoom(zoom ? 0 : 1));
      stage.addEventListener('wheel', (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        const cur = zoom || img.clientWidth / (img.naturalWidth || 1);
        setZoom(Math.max(0.05, Math.min(16, cur * (e.deltaY < 0 ? 1.15 : 1 / 1.15))));
      }, { passive: false });
      bar.append(
        h('button', { class: 'icon-btn', title: 'Zoom out', html: icons.minus, onclick: () => setZoom(Math.max(0.05, (zoom || img.clientWidth / (img.naturalWidth || 1)) / 1.25)) }),
        zl,
        h('button', { class: 'icon-btn', title: 'Zoom in', html: icons.plus, onclick: () => setZoom(Math.min(16, (zoom || img.clientWidth / (img.naturalWidth || 1)) * 1.25)) }),
        h('button', { class: 'btn sm pv-btn', title: 'Fit to window', onclick: () => setZoom(0) }, 'Fit'),
        h('button', { class: 'btn sm pv-btn', title: 'Actual size', onclick: () => setZoom(1) }, '1:1'));
      if (/\.svg$/i.test(t.path)) bar.append(h('button', { class: 'btn sm pv-btn', title: 'Edit the SVG source', onclick: async () => { await closeTab(t); openFile(t.path, null, { asText: true }); } }, 'Edit as Text'));
      bar.append(h('button', { class: 'icon-btn', title: 'Reload', html: icons.refresh, onclick: async () => { try { const st = await call('stat', { path: t.path }); t.mtime = st.mtime; t.size = st.size; } catch {} img.src = rawUrl(t); } }));
      t.el.append(bar, stage);
    }
    previewHost.append(t.el);
  }

  async function openFile(path, line, opts = {}) {
    forceBig = false;
    let t = S.tabs.find((x) => x.path === path);
    if (!t && PREVIEW.test(path) && !opts.asText) {
      let st;
      try { st = await call('stat', { path }); } catch (e) { toast(e.message, 'error'); return; }
      t = S.tabs.find((x) => x.path === path);
      if (!t) {
        t = { path, mtime: st.mtime, size: st.size, dirty: false, kind: /\.pdf$/i.test(path) ? 'pdf' : 'image' };
        buildPreview(t);
        const i = S.active ? S.tabs.indexOf(S.active) + 1 : S.tabs.length;
        S.tabs.splice(i, 0, t);
      }
    }
    if (!t) {
      let r;
      try { r = await call('read', { path }); } catch (e) { toast(e.message, 'error'); return; }
      t = S.tabs.find((x) => x.path === path); // opened meanwhile
      if (!t) {
        t = { path, mtime: r.mtime, size: r.size, dirty: false };
        if (r.binary) t.kind = 'binary';
        else if (r.tooLarge) t.kind = 'large';
        else {
          t.kind = 'text';
          t.state = makeState(r.content, t);
          t.saved = t.state.doc;
        }
        const i = S.active ? S.tabs.indexOf(S.active) + 1 : S.tabs.length;
        S.tabs.splice(i, 0, t);
        if (t.kind === 'text') loadLanguage(t);
      }
    }
    activate(t);
    if (line && t.kind === 'text') {
      const l = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)));
      view.dispatch({ selection: { anchor: l.from }, effects: EditorView.scrollIntoView(l.from, { y: 'center' }) });
      view.focus();
    }
  }

  function currentDoc(t) { return t === S.active ? view.state.doc : t.state.doc; }

  async function save(t = S.active, force = false) {
    if (!t || t.kind !== 'text') return false;
    const doc = currentDoc(t);
    sMsg.innerHTML = '<span class="spinner"></span> Saving'; sMsg.classList.add('on');
    try {
      const r = await call('write', { path: t.path, content: doc.toString(), mtime: t.mtime, force });
      t.mtime = r.mtime;
      t.saved = doc;
      setDirty(t, !currentDoc(t).eq(doc));
      flash('✓ Saved');
      scm.refreshSoon();
      S.fileCache = null;
      return true;
    } catch (e) {
      sMsg.textContent = ''; sMsg.classList.remove('on');
      if (e.code === 'conflict') {
        const c = await modal({ title: 'File changed on the server', message: `${basename(t.path)} was modified outside this editor.\nYou can overwrite it with your version or reload the server version.`,
          buttons: [{ label: 'Cancel', value: null }, { label: 'Reload Server Version', value: 'reload' }, { label: 'Overwrite', value: 'over', kind: 'danger' }] });
        if (c === 'over') return save(t, true);
        if (c === 'reload') return reloadFromServer(t);
        return false;
      }
      toast('Save failed: ' + e.message, 'error');
      return false;
    }
  }

  async function reloadFromServer(t) {
    try {
      const r = await call('read', { path: t.path });
      if (r.binary || r.tooLarge) { toast('Can\'t reload the file as text', 'error'); return false; }
      t.mtime = r.mtime;
      const st = makeState(r.content, t);
      if (t === S.active) { view.setState(st); t.state = st; } else t.state = st;
      t.saved = st.doc;
      setDirty(t, false);
      loadLanguage(t);
      flash('Reloaded the server version');
      return true;
    } catch (e) { toast(e.message, 'error'); return false; }
  }

  let flashTimer;
  function flash(msg) {
    sMsg.textContent = msg;
    sMsg.classList.toggle('on', !!msg);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { sMsg.textContent = ''; sMsg.classList.remove('on'); }, 2500);
  }

  async function closeTab(t, { skipConfirm = false } = {}) {
    if (t.dirty && !skipConfirm) {
      const c = await modal({ title: `Save changes to ${basename(t.path)}?`, message: 'Your changes will be lost if you don\'t save them.',
        buttons: [{ label: 'Don\'t Save', value: 'discard' }, { label: 'Cancel', value: null }, { label: 'Save', value: 'save', kind: 'primary' }] });
      if (!c) return false;
      if (c === 'save' && !(await save(t))) return false;
    }
    const i = S.tabs.indexOf(t);
    if (i < 0) return true;
    S.tabs.splice(i, 1);
    if (t.kind === 'diff') { try { t.mv?.destroy(); } catch {} t.el.remove(); }
    if (t.kind === 'image' || t.kind === 'pdf') t.el.remove();
    reportDirty(S.tabs.filter((x) => x.dirty).length);
    if (S.active === t) {
      S.active = null;
      const next = S.tabs[i] || S.tabs[i - 1] || null;
      if (next) activate(next);
      else { view.setState(EditorState.create({ doc: '' })); renderTabs(); renderPlaceholder(); updateCursor(); markActiveRow(); }
    } else renderTabs();
    return true;
  }

  // ---------------- API wrapper with disconnect detection ----------------
  async function call(op, body) {
    try {
      return await api(op, { id: S.conn.id, ...body });
    } catch (e) {
      if (e.code === 'disconnected' || e.code === 'no_conn') setDown(true, e.message);
      throw e;
    }
  }

  function setDown(down, msg) {
    if (S.down === down) return;
    S.down = down;
    statusbar.classList.toggle('down', down);
    wsEl.classList.toggle('down', down);
    banner.innerHTML = '';
    if (down) {
      notify((msg || 'Disconnected from the server') + ` (${S.conn.label})`, 'warning');
      banner.append(h('span', {}, '⚠ ' + (msg || 'Disconnected from the server') + ' — your open edits are kept.'), h('span', { class: 'sp' }),
        h('button', { class: 'btn primary', onclick: reconnect }, 'Reconnect'));
      banner.style.display = '';
    } else banner.style.display = 'none';
  }

  let reconnecting = false;
  async function reconnect() {
    if (reconnecting) return;
    reconnecting = true;
    const btn = banner.querySelector('button');
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Connecting'; }
    try {
      const r = await connectFlow(S.req);
      if (r) {
        const old = S.conn.id;
        S.conn = r.conn; S.req = r.req;
        api('disconnect', { id: old }).catch(() => {});
        setDown(false);
        term.reviveAll();
        refreshDir(S.root);
        restartForwards();
        scm.refresh();
        toast('Reconnected', 'ok');
      }
    } catch (e) {
      toast('Reconnect failed: ' + e.message, 'error');
    } finally {
      reconnecting = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Reconnect'; }
    }
  }

  const statusTimer = setInterval(() => { if (!S.down) call('status', {}).catch(() => {}); }, 8000);
  cleanups.push(() => clearInterval(statusTimer));

  // ---------------- file tree ----------------
  const nodes = new Map();

  function saveExpanded() { store.set('expanded:' + S.conn.label, [...S.expanded].slice(-300)); }

  async function loadChildren(dirPath, container, depth) {
    let res;
    try { res = await call('ls', { path: dirPath }); } catch (e) {
      container.innerHTML = '';
      container.append(h('div', { class: 'row', style: { paddingLeft: 8 + depth * 12 + 16 + 'px', color: '#ff8f93', cursor: 'default' } }, e.message));
      return;
    }
    // drop stale nodes under this dir
    for (const p of [...nodes.keys()]) if (p.startsWith(dirPath === '/' ? '/' : dirPath + '/') && p !== dirPath) nodes.delete(p);
    container.innerHTML = '';
    if (!res.entries.length) container.append(h('div', { class: 'row', style: { paddingLeft: 8 + depth * 12 + 16 + 'px', color: 'var(--fg3)', cursor: 'default' } }, '(empty)'));
    const reopen = [];
    for (const e of res.entries) {
      const n = makeNode(join(dirPath, e.name), e, depth);
      container.append(n.wrap);
      if (e.dir && S.expanded.has(n.path)) reopen.push(n);
    }
    markActiveRow();
    fillSizes(dirPath);
    await Promise.all(reopen.map((n) => expand(n)));
  }

  function makeNode(path, e, depth) {
    const chev = h('span', { class: 'chev', html: e.dir ? icons.chevRight : '' });
    const ico = h('span', { class: 'ico', html: e.dir ? icons.folder : fileIcon(e.name) });
    const row = h('div', { class: 'row' + (e.link ? ' link' : '') + (e.dir ? ' dir' : ''), style: { paddingLeft: 4 + depth * 12 + 'px' }, title: path + (e.link ? ' (symlink)' : '') },
      chev, ico, h('span', { class: 'nm' }, e.name));
    const sz = h('span', { class: 'sz', 'data-sz': e.dir ? '' : fmtSize(e.size) });
    row.draggable = true;
    row.addEventListener('dragstart', (ev) => { ev.dataTransfer.setData('text/claudia-path', path); ev.dataTransfer.setData('text/plain', path); ev.dataTransfer.effectAllowed = 'copy'; });
    row.append(sz);
    const wrap = h('div', {}, row);
    const n = { path, e, depth, row, wrap, chev, ico, sz, kids: null, open: false };
    row.addEventListener('click', () => { if (e.dir) (n.open ? collapse(n) : expand(n)); else openFile(path); });
    row.addEventListener('contextmenu', (ev) => { ev.preventDefault(); nodeMenu(ev, n); });
    nodes.set(path, n);
    return n;
  }

  async function expand(n) {
    if (n.open) return;
    n.open = true;
    S.expanded.add(n.path); saveExpanded();
    n.chev.classList.add('open');
    n.ico.innerHTML = icons.folderOpen;
    n.kids = h('div', {}, h('div', { class: 'row', style: { paddingLeft: 4 + (n.depth + 1) * 12 + 16 + 'px', color: 'var(--fg3)' } }, 'Loading…'));
    n.wrap.append(n.kids);
    await loadChildren(n.path, n.kids, n.depth + 1);
  }

  function collapse(n) {
    n.open = false;
    S.expanded.delete(n.path); saveExpanded();
    n.chev.classList.remove('open');
    n.ico.innerHTML = icons.folder;
    n.kids?.remove(); n.kids = null;
  }

  function collapseAll() {
    S.expanded.clear(); saveExpanded();
    renderTree();
  }

  function renderTree() {
    nodes.clear();
    treeEl.innerHTML = '';
    titleEl.title = S.root;
    rootName.textContent = basename(S.root) || '/';
    rootName.title = S.root;
    rootSize.textContent = '';
    dirSizeCache.clear();
    updateTopbar();
    const kids = h('div');
    treeEl.append(kids);
    loadChildren(S.root, kids, 0);
  }

  async function refreshDir(dir) {
    if (dir === S.root) { renderTree(); return; }
    const n = nodes.get(dir);
    if (n && n.open && n.kids) await loadChildren(n.path, n.kids, n.depth + 1);
  }

  function markActiveRow() {
    treeEl.querySelectorAll('.row.active').forEach((r) => r.classList.remove('active'));
    const n = S.active && nodes.get(S.active.path);
    if (n) n.row.classList.add('active');
  }

  async function setRoot(p) {
    try {
      const st = await call('stat', { path: p });
      if (!st.dir) { toast('Not a folder', 'error'); return; }
      S.root = st.path;
      store.set('root:' + S.conn.label, S.root);
      store.set('recentRoots:' + S.conn.label, [S.root, ...store.get('recentRoots:' + S.conn.label, []).filter((x) => x !== S.root)].slice(0, 8));
      if (sessions) renderSessions();
      if (sideTab === 'files') loadClaudeFiles();
      S.fileCache = null;
      renderTree();
      scm.refresh();
      loadSys();
    } catch (e) { toast(e.message, 'error'); }
  }

  // VS Code-style "Open Folder" quick pick: type a path or click through folders
  function folderDialog() {
    let cur = S.root;
    const input = h('input', { class: 'input', spellcheck: 'false', placeholder: 'Folder path (e.g. ~/project)' });
    const list = h('div', { class: 'pal-list' });
    const openBtn = h('button', { class: 'btn primary sm' }, 'Open Folder');
    const box = h('div', { class: 'modal palette folder-pick' },
      h('div', { class: 'pick-head' }, input, openBtn), list,
      h('div', { class: 'pick-foot muted' }, 'Click a folder to go into it · Enter: open the typed path · Esc: close'));
    const ov = h('div', { class: 'overlay' }, box);
    const close = () => { ov.remove(); document.removeEventListener('keydown', onEsc, true); };
    const onEsc = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', onEsc, true);
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    document.body.append(ov);
    const expandHome = (p) => (p === '~' ? S.conn.home : p.startsWith('~/') ? S.conn.home + p.slice(1) : p);
    const choose = async (p) => { close(); await setRoot(expandHome(p)); };
    openBtn.onclick = () => choose(cur);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); const v = input.value.trim(); if (v) choose(v); } });
    async function show(dir) {
      cur = dir;
      input.value = prettyPath(dir);
      openBtn.title = dir;
      list.innerHTML = '';
      const item = (ico, name, sub, fn) => h('div', { class: 'pal-item', onclick: fn }, h('span', { class: 'ico', html: ico, style: { width: '15px', height: '15px', display: 'inline-flex', alignSelf: 'center' } }), h('span', { class: 'pn' }, name), sub && h('span', { class: 'pd' }, sub));
      if (dir !== '/') list.append(item(icons.folder, '..', 'parent folder', () => show(dirname(dir))));
      const recent = store.get('recentRoots:' + S.conn.label, []).filter((x) => x !== dir);
      if (dir === S.root && recent.length) {
        list.append(h('div', { class: 'pick-sec' }, 'Recent folders'));
        for (const r of recent) list.append(item(icons.folder, basename(r) || '/', prettyPath(r), () => choose(r)));
        list.append(h('div', { class: 'pick-sec' }, 'Folders'));
      }
      try {
        const r = await call('ls', { path: dir });
        const dirs = r.entries.filter((e) => e.dir);
        if (!dirs.length) list.append(h('div', { class: 'pal-empty' }, 'No sub-folders'));
        for (const e of dirs) list.append(item(icons.folder, e.name, null, () => show(join(dir, e.name))));
      } catch (e) { list.append(h('div', { class: 'pal-empty' }, e.message)); }
    }
    show(S.root);
    setTimeout(() => input.focus(), 0);
  }

  // switch to another server without going back to the home screen
  async function switchConnDialog() {
    const input = h('input', { class: 'input', spellcheck: 'false', placeholder: 'Search servers, or type user@host and press Enter' });
    const list = h('div', { class: 'pal-list' }, h('div', { class: 'pal-empty' }, 'Loading…'));
    const box = h('div', { class: 'modal palette' }, input, list);
    const ov = h('div', { class: 'overlay' }, box);
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKeyD, true); };
    let items = [], sel = 0;
    const onKeyD = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, items.length - 1); render(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
      else if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        if (items[sel]) pick(items[sel]);
        else if (input.value.trim()) pick({ req: { host: input.value.trim() } });
      }
    };
    document.addEventListener('keydown', onKeyD, true);
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    document.body.append(ov);
    input.focus();
    const recent = store.get('recent', []);
    let cfg = [];
    try { cfg = (await getHosts()).hosts; } catch {}
    const all = [
      ...recent.map((r) => ({ name: r.host, sub: r.label + (r.jump ? ' via ' + r.jump : ''), req: { host: r.host, user: r.user, port: r.port, jump: r.jump, keyPath: r.keyPath }, tag: 'recent' })),
      ...cfg.filter((c) => !recent.some((r) => r.host === c.alias)).map((c) => ({ name: c.alias, sub: `${c.user}@${c.hostname}${c.port !== 22 ? ':' + c.port : ''}`, req: { host: c.alias }, tag: 'config' })),
      { name: 'Back to Start', sub: 'Disconnect and return to the server list', home: true },
    ];
    function render() {
      const q = input.value.trim().toLowerCase();
      items = all.filter((x) => !q || x.name.toLowerCase().includes(q) || (x.sub || '').toLowerCase().includes(q));
      sel = Math.min(sel, Math.max(0, items.length - 1));
      list.innerHTML = '';
      if (!items.length) list.append(h('div', { class: 'pal-empty' }, 'Press Enter to connect to what you typed'));
      items.forEach((x, i) => {
        const isCur = x.req && (x.req.host === S.req.host);
        list.append(h('div', { class: 'pal-item' + (i === sel ? ' on' : ''), onmousedown: (e) => { e.preventDefault(); pick(x); } },
          h('span', { class: 'ico', html: x.home ? icons.eject : icons.server, style: { width: '15px', height: '15px', display: 'inline-flex', alignSelf: 'center' } }),
          h('span', { class: 'pn' }, x.name), h('span', { class: 'pd' }, x.sub || ''), isCur ? h('span', { class: 'badge' }, 'current') : null));
      });
      list.children[sel]?.scrollIntoView({ block: 'nearest' });
    }
    input.addEventListener('input', () => { sel = 0; render(); });
    render();
    async function pick(x) {
      close();
      if (x.home) { disconnect(); return; }
      if (x.req.host === S.req.host && !x.req.user) return;
      const dirty = S.tabs.filter((t) => t.dirty);
      if (dirty.length && !(await confirmBox('Switch to another server?', `Unsaved changes in ${dirty.length} file(s) will be lost.`, 'Switch', true))) return;
      flash('Connecting…');
      try {
        const r = await connectFlow(x.req);
        if (!r) { flash(''); return; }
        addRecent(r.req, r.conn.label);
        teardown();
        onSwitch(r);
      } catch (e) { flash(''); toast('Connection failed: ' + e.message, 'error'); }
    }
  }

  function nodeMenu(ev, n) {
    const dir = n.e.dir ? n.path : dirname(n.path);
    const items = [];
    if (!n.e.dir) items.push({ label: 'Open', action: () => openFile(n.path) });
    if (n.e.dir) items.push({ label: 'Open as Root Folder', action: () => setRoot(n.path) });
    items.push(
      { label: 'New File…', action: () => newFile(dir) },
      { label: 'New Folder…', action: () => newFolder(dir) },
      '-',
      { label: 'Rename…', action: () => renameNode(n) },
      { label: 'Copy Path', action: () => copyText(n.path).then(() => flash('Path copied')) },
      { label: 'Open Terminal Here', action: () => openTerminal(dir) },
      { label: 'Refresh', action: () => refreshDir(dir) },
      '-',
      { label: 'Delete…', danger: true, action: () => deleteNode(n) },
    );
    contextMenu(ev.clientX, ev.clientY, items);
  }

  async function ensureOpen(dir) {
    if (dir === S.root) return;
    const n = nodes.get(dir);
    if (n && !n.open) await expand(n);
  }

  // Expand the tree down to `p` and highlight it.
  async function reveal(p) {
    if (!p.startsWith(S.root === '/' ? '/' : S.root + '/')) return;
    const parts = relTo(S.root, p).split('/').slice(0, -1);
    let cur = S.root;
    for (const part of parts) {
      cur = join(cur, part);
      const n = nodes.get(cur);
      if (!n) return;
      if (!n.open) await expand(n);
    }
    markActiveRow();
    nodes.get(p)?.row.scrollIntoView({ block: 'nearest' });
  }

  async function newFile(dir) {
    const name = await promptText('New File', '', { message: dir, placeholder: 'File name (e.g. main.py, src/util.js)' });
    if (!name) return;
    const p = join(dir, name);
    try {
      if (name.includes('/')) await mkdirs(dir, dirname(name));
      await call('create', { path: p });
      S.fileCache = null;
      await ensureOpen(dir);
      await refreshDir(dir);
      await openFile(p);
      await reveal(p);
    } catch (e) { toast(e.message, 'error'); }
  }

  async function mkdirs(base, rel) {
    let cur = base;
    for (const part of rel.split('/').filter(Boolean)) {
      cur = join(cur, part);
      try { await call('mkdir', { path: cur }); } catch (e) { const st = await call('stat', { path: cur }).catch(() => null); if (!st || !st.dir) throw e; }
    }
  }

  async function newFolder(dir) {
    const name = await promptText('New Folder', '', { message: dir, placeholder: 'Folder name' });
    if (!name) return;
    try {
      await mkdirs(dir, name);
      await ensureOpen(dir);
      await refreshDir(dir);
    } catch (e) { toast(e.message, 'error'); }
  }

  async function renameNode(n) {
    const name = await promptText('Rename', basename(n.path), { selectBase: !n.e.dir });
    if (!name || name === basename(n.path)) return;
    const to = join(dirname(n.path), name);
    try {
      await call('rename', { path: n.path, to });
      for (const t of S.tabs) {
        if (t.path === n.path) t.path = to;
        else if (t.path.startsWith(n.path + '/')) t.path = to + t.path.slice(n.path.length);
      }
      if (S.expanded.has(n.path)) { S.expanded.delete(n.path); S.expanded.add(to); }
      S.fileCache = null;
      renderTabs();
      await refreshDir(dirname(n.path));
    } catch (e) { toast(e.message, 'error'); }
  }

  async function deleteNode(n) {
    const ok = await confirmBox('Delete?', `${n.path}${n.e.dir ? '\n\nEverything inside the folder will be deleted. This can\'t be undone.' : '\n\nThis can\'t be undone.'}`, 'Delete', true);
    if (!ok) return;
    try {
      await call('delete', { path: n.path });
      for (const t of [...S.tabs]) if (t.path === n.path || t.path.startsWith(n.path + '/')) await closeTab(t, { skipConfirm: true });
      S.fileCache = null;
      await refreshDir(dirname(n.path));
      flash('Deleted');
    } catch (e) { toast(e.message, 'error'); }
  }

  // ---------------- terminal panel ----------------
  function openTerminal(dir, extra = {}) { if (termHidden) toggleTerm(true); term.create(dir, extra); }

  function renderTermEmpty() {
    termEmpty.innerHTML = '';
    termEmpty.append(h('div', { class: 'muted' }, 'No open terminals'),
      h('div', { style: { display: 'flex', gap: '8px' } },
        h('button', { class: 'btn primary', onclick: () => openClaude('new') }, 'New Claude Conversation'),
        h('button', { class: 'btn', onclick: () => openTerminal(S.root) }, 'Plain Terminal')));
    termEmpty.style.display = term.list.length ? 'none' : '';
  }

  function showPorts(on) {
    portsPane.style.display = on ? '' : 'none';
    term.body.style.display = on ? 'none' : '';
    portsTab.classList.toggle('on', on);
    if (on) {
      termEmpty.style.display = 'none';
      for (const t of term.list) t.tab.classList.remove('on');
      renderForwards(true);
    } else {
      if (term.active) term.active.tab.classList.add('on');
      termEmpty.style.display = term.list.length ? 'none' : '';
    }
  }

  let convosOpen = store.get('convosOpen', true);
  function toggleConvos(on = !convosOpen) {
    convosOpen = on;
    store.set('convosOpen', on);
    panel.classList.toggle('side-off', !on);
    if (!on) panel.classList.remove('overlay-on');
    if (on) showSideTab(sideTab);
    markSideBtns();
    requestAnimationFrame(() => term.fitActive());
  }
  const sideVisible = () => convosOpen && (!panel.classList.contains('narrow') || panel.classList.contains('overlay-on'));

  // ---------------- Claude ----------------
  function shortTitle(s) { const t = s.title || s.firstPrompt || s.id; return t.length > 28 ? t.slice(0, 28) + '…' : t; }

  function splitMenu(e) {
    const r = e.currentTarget.getBoundingClientRect();
    contextMenu(r.left - 200, r.bottom + 4, [
      { label: 'Split Right: New Claude Conversation', icon: 'claude', action: () => openClaude('new', null, { split: 'right' }) },
      { label: 'Split Down: New Claude Conversation', icon: 'claude', action: () => openClaude('new', null, { split: 'down' }) },
      { label: 'Split Right: Terminal', icon: 'split', action: () => openTerminal(term.active?.cwd || S.root, { split: 'right' }) },
      { label: 'Split Down: Terminal', icon: 'splitDown', action: () => openTerminal(term.active?.cwd || S.root, { split: 'down' }) },
      { label: (settings().claudeUI === 'terminal' ? 'Split Right: Claude Chat Panel' : 'Split Right: Claude in Terminal (CLI)'), action: () => openClaude('new', null, { split: 'right', ui: settings().claudeUI === 'terminal' ? 'chat' : 'terminal' }) },
    ]);
  }

  function openClaude(mode, sess, extra = {}) {
    const st = settings();
    const cwd = sess ? sess.cwd : S.root;
    if ((extra.ui || st.claudeUI || 'chat') === 'chat') {
      showPorts(false);
      if (termHidden) toggleTerm(true);
      const title = sess ? shortTitle(sess) : (mode === 'continue' ? 'Claude (continued)' : 'Claude');
      term.createChat(cwd, { split: extra.split, title }, (t) => createChat({
        connId: () => S.conn.id,
        cwd,
        cmd: claudeBase(st),
        mode: st.chatMode || 'default',
        model: store.get('chatModel', ''),
        resume: sess ? sess.id : null,
        cont: mode === 'continue',
        files: async () => { const f = await getFiles(); return cwd === S.root ? f : f.map((x) => join(S.root, x)); },
        transcript: (id) => call('claude_transcript', { sessionId: id }),
        openFile: (p) => openFile(p),
        onTitle: (title) => term.setTitle(t, title),
        onMode: (m) => setHostSettings(S.hk, { chatMode: m }),
        onSession: () => { sessions = null; if (sideVisible() && sideTab === 'chats') setTimeout(loadSessions, 800); },
        onBusy: (b) => { t.tab && t.tab.classList.toggle('working', b); },
      }));
      return;
    }
    const cmd = claudeCommand(st, sess ? { resume: sess.id } : mode);
    // after a reconnect, continue the same conversation instead of starting a new one
    const restartCmd = sess ? cmd : claudeCommand(st, 'continue');
    showPorts(false);
    if (termHidden) toggleTerm(true);
    term.create(cwd, { ...extra, cmd, restartCmd, claude: true, title: sess ? shortTitle(sess) : (mode === 'continue' ? 'Claude (continued)' : 'Claude') });
  }

  const claudeList = h('div', { class: 'slist' });
  const onlyHere = h('input', { type: 'checkbox' });
  onlyHere.checked = store.get('claudeOnlyHere', true);
  onlyHere.addEventListener('change', () => { store.set('claudeOnlyHere', onlyHere.checked); renderSessions(); });
  const rcState = h('span', { class: 'muted', style: { fontSize: '11px' } });
  // side split: shows either the conversation list or the Claude settings (one at a time)
  let sideTab = store.get('sideTab', 'chats');
  const sideTitle = h('span', { class: 'side-title' });
  const chatsView = h('div', { class: 'side-view' },
    h('div', { class: 'convo-sub' },
      h('label', { class: 'chk-inline' }, onlyHere, 'This folder only'), h('span', { class: 'sp' }), rcState,
      h('button', { class: 'icon-btn', title: 'Continue the last conversation in this folder', html: icons.cont, onclick: () => openClaude('continue') })),
    claudeList);
  const cfList = h('div', { class: 'slist' });
  const filesView = h('div', { class: 'side-view' }, cfList);
  convoPane.append(
    h('div', { class: 'convo-head' }, sideTitle, h('span', { class: 'sp' }),
      h('button', { class: 'icon-btn', title: 'Refresh', html: icons.refresh, onclick: () => (sideTab === 'chats' ? loadSessions() : loadClaudeFiles()) }),
      h('button', { class: 'icon-btn', title: 'Close', html: icons.close, onclick: () => closeSide() })),
    chatsView, filesView);
  function openSide(tab) {
    if (sideVisible() && sideTab === tab) { closeSide(); return; }
    if (!convosOpen) toggleConvos(true);
    if (panel.classList.contains('narrow')) panel.classList.add('overlay-on');
    showSideTab(tab);
  }
  function closeSide() {
    if (panel.classList.contains('narrow')) { panel.classList.remove('overlay-on'); markSideBtns(); }
    else toggleConvos(false);
  }
  function markSideBtns() {
    const vis = sideVisible();
    sideBtn.classList.toggle('on', vis && sideTab === 'chats');
    gearBtn.classList.toggle('on', vis && sideTab === 'files');
  }
  function showSideTab(t) {
    sideTab = t;
    markSideBtns();
    store.set('sideTab', t);
    sideTitle.textContent = t === 'chats' ? 'Conversations' : 'Claude Settings';
    chatsView.style.display = t === 'chats' ? '' : 'none';
    filesView.style.display = t === 'files' ? '' : 'none';
    if (t === 'chats' && !sessions) loadSessions();
    if (t === 'files') loadClaudeFiles();
  }

  const cfKinds = { memory: 'Memory', settings: 'Settings', mcp: 'MCP', command: 'Command', agent: 'Agent', skill: 'Skill' };
  const cfTemplates = {
    memory: '# Project notes\n\nWrite down what Claude should know about this project.\n\n- Build: \n- Test: \n- Conventions: \n',
    settings: '{\n  "permissions": {\n    "allow": [],\n    "deny": []\n  }\n}\n',
  };
  // settings list, grouped by type / date / session (collapsible groups)
  let cfFiles = [];
  let cfGroupBy = store.get('cfGroupBy', 'kind');
  const cfCollapsed = new Set(store.get('cfCollapsed', []));
  const scopeName = { project: 'Project', user: 'User', system: 'System' };
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  async function loadClaudeFiles() {
    cfList.innerHTML = '';
    cfList.append(h('div', { class: 'side-note' }, h('span', { class: 'spinner' }), ' Loading…'));
    try { cfFiles = (await call('claude_files', { path: S.root })).files; } catch (e) { cfList.innerHTML = ''; cfList.append(h('div', { class: 'side-note' }, e.message)); return; }
    renderClaudeFiles();
  }

  function dateBucket(t) {
    if (!t) return ['9', 'Not created yet'];
    const d = new Date(t * 1000), now = new Date();
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    if (diff <= 0) return ['0', 'Today'];
    if (diff === 1) return ['1', 'Yesterday'];
    if (diff < 7) return ['2', 'This week'];
    if (diff < 31) return ['3', 'This month'];
    return ['4', 'Older'];
  }

  function groupOf(f) {
    if (cfGroupBy === 'date') return dateBucket(f.exists ? f.mtime : 0);
    if (cfGroupBy === 'session') {
      const m = f.path.match(UUID);
      if (!m) return f.auto ? ['~1', 'Auto memory (no session)'] : ['~2', 'Not tied to a session'];
      const sess = (sessions || []).find((x) => x.id.toLowerCase() === m[0].toLowerCase());
      const t = sess ? (sess.title || sess.firstPrompt || '') : '';
      return [m[0], (t ? (t.length > 26 ? t.slice(0, 26) + '…' : t) + '  ' : '') + '#' + m[0].slice(0, 8)];
    }
    // by type: auto memory gets its own group
    const order = { memory: 0, settings: 2, mcp: 3, command: 4, agent: 5, skill: 6 };
    if (f.kind === 'memory' && f.auto) return ['1', 'Auto memory'];
    return [String(order[f.kind] ?? 9), cfKinds[f.kind] || f.kind];
  }

  function renderClaudeFiles() {
    cfList.innerHTML = '';
    const seg = h('div', { class: 'seg' }, [['kind', 'byKind', 'Group by type'], ['date', 'byDate', 'Group by date'], ['session', 'bySession', 'Group by session']].map(([k, ic, tip]) =>
      h('button', { class: 'seg-btn' + (cfGroupBy === k ? ' on' : ''), title: tip, html: icons[ic], onclick: () => { cfGroupBy = k; store.set('cfGroupBy', k); renderClaudeFiles(); } })));
    const runBtn = h('button', { class: 'icon-btn', title: 'How Claude starts on this server (run settings)', html: icons.runSettings, onclick: async () => { await editHostSettings(S.hk, S.conn.label); renderRcState(); } });
    cfList.append(h('div', { class: 'cf-toolbar' }, seg, h('span', { class: 'sp' }), runBtn));
    const groups = new Map();
    const list = cfGroupBy === 'kind' ? cfFiles : cfFiles.filter((f) => f.exists || cfGroupBy !== 'session');
    for (const f of list) {
      const [key, title] = groupOf(f);
      if (!groups.has(key)) groups.set(key, { title, items: [] });
      groups.get(key).items.push(f);
    }
    const keys = [...groups.keys()].sort((a, b) => (cfGroupBy === 'session' ? (a === '~') - (b === '~') || 0 : a.localeCompare(b)));
    if (cfGroupBy === 'session') keys.sort((a, b) => (a.startsWith('~') - b.startsWith('~')) || (a.startsWith('~') && b.startsWith('~') ? a.localeCompare(b) : 0) || Math.max(...groups.get(b).items.map((x) => x.mtime || 0)) - Math.max(...groups.get(a).items.map((x) => x.mtime || 0)));
    for (const key of keys) {
      const g = groups.get(key);
      const ck = cfGroupBy + ':' + key;
      const closed = cfCollapsed.has(ck);
      const body = h('div', { class: 'cf-body', style: { display: closed ? 'none' : '' } });
      const head = h('div', { class: 'cf-sec' + (closed ? ' closed' : ''), onclick: () => {
        const nowClosed = !cfCollapsed.has(ck);
        if (nowClosed) cfCollapsed.add(ck); else cfCollapsed.delete(ck);
        store.set('cfCollapsed', [...cfCollapsed].slice(-200));
        body.style.display = nowClosed ? 'none' : '';
        head.classList.toggle('closed', nowClosed);
      } }, h('span', { class: 'cf-chev', html: icons.chevDown }), h('span', { class: 'cf-sec-t' }, g.title), h('span', { class: 'cnt' }, g.items.length));
      g.items.sort((a, b) => (cfGroupBy === 'kind' ? 0 : (b.mtime || 0) - (a.mtime || 0)));
      for (const f of g.items) body.append(cfRow(f));
      cfList.append(head, body);
    }
  }

  function cfRow(f) {
    const when = f.exists && f.mtime ? ago(f.mtime) : '';
    return h('div', { class: 'cf-item' + (f.exists ? '' : ' missing'), title: f.path + (f.exists ? '' : '\n(not created yet — click to create)'),
      onclick: async () => {
        if (!f.exists) {
          try {
            await mkdirs('/', dirname(f.path));
            await call('write', { path: f.path, content: cfTemplates[f.kind] || '' });
          } catch (e) { toast(e.message, 'error'); return; }
          loadClaudeFiles();
        }
        openFile(f.path);
      } },
      cfGroupBy === 'kind' ? h('span', { class: 'cf-scope s-' + f.scope }, scopeName[f.scope] || f.scope) : h('span', { class: 'cf-kind k-' + f.kind }, cfKinds[f.kind] || f.kind),
      h('span', { class: 'cf-name' }, cfGroupBy === 'session' ? f.label.replace(UUID, '').replace(/^[/\s]+/, '') || f.label : f.label),
      f.exists ? h('span', { class: 'cf-when' }, when) : h('span', { class: 'cf-add' }, '+ Create'));
  }
  let sessions = null;

  function renderRcState() {
    const st = settings();
    rcState.textContent = st.remoteControl ? 'Remote Control on' : '';
    rcState.title = 'Change it in Claude Settings (⚙)';
  }

  function ago(sec) {
    const d = Date.now() / 1000 - sec;
    if (d < 60) return 'just now';
    if (d < 3600) return `${Math.floor(d / 60)}m ago`;
    if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
    if (d < 86400 * 30) return `${Math.floor(d / 86400)}d ago`;
    return new Date(sec * 1000).toLocaleDateString();
  }

  async function loadSessions() {
    claudeList.innerHTML = '';
    claudeList.append(h('div', { class: 'side-note' }, h('span', { class: 'spinner' }), ' Loading conversations…'));
    try {
      const r = await call('claude_sessions', {});
      sessions = r.sessions;
      if (r.missing) sessions.missing = true;
      // remember recent ones so they can be picked before connecting next time
      store.set('sessions:' + S.hk, sessions.slice(0, 15).map((x) => ({ id: x.id, cwd: x.cwd, title: x.title, firstPrompt: x.firstPrompt, mtime: x.mtime })));
    } catch (e) { claudeList.innerHTML = ''; claudeList.append(h('div', { class: 'side-note' }, e.message)); return; }
    renderSessions();
  }

  function renderSessions() {
    if (!sessions) return;
    claudeList.innerHTML = '';
    const inRoot = (c) => c === S.root || c.startsWith(S.root === '/' ? '/' : S.root + '/');
    const list = onlyHere.checked ? sessions.filter((x) => inRoot(x.cwd)) : sessions;
    if (!list.length) {
      claudeList.append(h('div', { class: 'side-note' }, sessions.missing ? 'Claude Code hasn\'t been used on this server yet.\nStart a new conversation to begin.' :
        onlyHere.checked && sessions.length ? `No conversations in ${basename(S.root)}. Uncheck "This folder only" to see ${sessions.length} from other folders.` : 'No conversations.'));
      claudeList.lastChild.style.whiteSpace = 'pre-wrap';
      return;
    }
    for (const x of list) {
      const where = relTo(S.root, x.cwd);
      claudeList.append(h('div', { class: 'sitem', title: `${x.title || x.firstPrompt}\n\nFolder: ${x.cwd}\nClick to resume this conversation`, onclick: () => openClaude(null, x) },
        h('div', { class: 'st' }, x.title || x.firstPrompt),
        h('div', { class: 'sm2' }, ago(x.mtime), '  ·  ', where === '' ? 'this folder' : (where.startsWith('/') ? where : './' + where),
          x.branch ? h('span', { class: 'br' }, '  ⎇ ' + x.branch) : null)));
    }
  }

  // ---------------- port forwarding (VS Code-style Ports view) ----------------
  const fList = h('div', { class: 'ports-table' });
  const fAddRow = h('div', { class: 'pt-add', style: { display: 'none' } });
  const fAuto = h('input', { type: 'checkbox' });
  fAuto.checked = store.get('fwdAutoStart', true);
  fAuto.onchange = () => store.set('fwdAutoStart', fAuto.checked);
  const fInput = h('input', { class: 'input', spellcheck: 'false', placeholder: 'Port number or address (e.g. 3000 or 10.1.2.3:5432)' });
  fAddRow.append(h('span', { class: 'pt-add-ico', html: icons.plus }), fInput,
    h('label', { class: 'chk-inline', title: 'Forward this port again whenever you connect to this server' }, fAuto, 'Auto-start'),
    h('button', { class: 'btn sm primary', onclick: () => addForwardFromForm() }, 'Forward'),
    h('button', { class: 'icon-btn', title: 'Cancel', html: icons.close, onclick: () => showAddRow(false) }));
  fInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addForwardFromForm(); }
    if (e.key === 'Escape') { e.preventDefault(); showAddRow(false); }
  });
  function showAddRow(on) {
    fAddRow.style.display = on ? '' : 'none';
    if (on) { fInput.value = ''; fInput.focus(); }
  }
  portsPane.append(
    h('div', { class: 'pt-toolbar' },
      h('button', { class: 'btn sm pt-fwd-btn', onclick: () => showAddRow(true) }, h('span', { html: icons.plus, style: { display: 'inline-flex' } }), 'Forward a Port'),
      h('span', { class: 'pt-hint' }, 'Ports on the server, reachable on this Mac through SSH'),
      h('span', { class: 'sp' }),
      h('button', { class: 'icon-btn', title: 'Refresh', html: icons.refresh, onclick: () => renderForwards(true) })),
    h('div', { class: 'pt-scroll' },
      h('div', { class: 'pt-row pt-head' }, h('span', {}, 'Port'), h('span', {}, 'Forwarded Address'), h('span', { class: 'pt-proc' }, 'Running Process'), h('span', { class: 'pt-origin' }, 'Origin'), h('span', {})),
      fAddRow, fList));

  // "3000", "db:5432", "8080:localhost:3000" (local:host:port)
  function parsePortInput(v) {
    v = v.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!v) return null;
    const parts = v.split(':');
    const num = (x) => (/^\d{1,5}$/.test(x) && +x > 0 && +x < 65536 ? +x : null);
    if (parts.length === 1) return num(parts[0]) && { localPort: num(parts[0]), remoteHost: 'localhost', remotePort: num(parts[0]), autoLocal: true };
    if (parts.length === 2) return num(parts[1]) && { localPort: num(parts[1]), remoteHost: parts[0] || 'localhost', remotePort: num(parts[1]), autoLocal: true };
    if (parts.length === 3) return num(parts[0]) && num(parts[2]) && { localPort: num(parts[0]), remoteHost: parts[1] || 'localhost', remotePort: num(parts[2]) };
    return null;
  }

  const sameSpec = (a, b) => a.localPort === b.localPort && a.remoteHost === b.remoteHost && a.remotePort === b.remotePort;

  async function addForwardFromForm() {
    const spec = parsePortInput(fInput.value);
    if (!spec) { fInput.classList.add('bad'); setTimeout(() => fInput.classList.remove('bad'), 800); fInput.focus(); return; }
    const auto = spec.autoLocal; delete spec.autoLocal;
    const r = await startForward(spec, true, auto);
    if (r) {
      if (fAuto.checked) {
        const saved = settings().forwards.filter((f) => !sameSpec(f, r));
        setHostSettings(S.hk, { forwards: [...saved, r] });
      }
      showAddRow(false);
      renderForwards();
    }
  }

  // autoLocal: like VS Code, use another local port when the same number is taken on this Mac
  async function startForward(spec, loud, autoLocal = false) {
    try {
      let r;
      try { r = await call('fwd_add', { fwd: spec }); } catch (e) {
        if (!(autoLocal && e.code === 'port_in_use')) throw e;
        r = await call('fwd_add', { fwd: { ...spec, localPort: 0 } });
        notify(`Port ${spec.localPort} is busy on this Mac, so ${spec.remoteHost}:${spec.remotePort} is on localhost:${r.localPort}`, 'info');
      }
      const got = { localPort: r.localPort, remoteHost: spec.remoteHost, remotePort: spec.remotePort };
      if (!S.forwards.some((f) => sameSpec(f, got))) S.forwards.push(got);
      if (loud) flash(`Forwarding localhost:${r.localPort} → ${spec.remoteHost}:${spec.remotePort}`);
      await renderForwards();
      return got;
    } catch (e) {
      toast(`Forwarding failed (localhost:${spec.localPort} → ${spec.remoteHost}:${spec.remotePort})\n${e.message}`, 'error');
      return null;
    }
  }

  async function restartForwards() {
    const want = [...S.forwards];
    S.forwards = [];
    for (const f of want) await startForward(f, false);
    await renderForwards();
  }

  let listening = [], listenAt = 0;
  // like promptText, but an empty answer is allowed (returns '' — null means cancelled)
  async function askText(title, value, placeholder) {
    const r = await modal({ title, fields: [{ name: 'v', value, placeholder }], buttons: [{ label: 'Cancel', value: null }, { label: 'OK', value: true, kind: 'primary' }] });
    return r && r.button === true ? r.values.v.trim() : null;
  }
  async function renderForwards(force = false) {
    let list = [];
    try { list = (await call('fwd_list', {})).forwards; } catch { return; }
    portsCount.textContent = list.length;
    portsCount.style.display = list.length ? '' : 'none';
    portsTab.title = 'Ports' + (list.length ? '\n' + list.map((f) => `localhost:${f.localPort} → ${f.remoteHost}:${f.remotePort}`).join('\n') : '');
    if (portsPane.style.display === 'none') return;
    if (force || Date.now() - listenAt > 8000) {
      try { listening = (await call('ports_listening', {})).ports || []; } catch { listening = []; }
      listenAt = Date.now();
    }
    const saved = settings().forwards;
    const fromConfig = S.conn.configForwards || [];
    const labels = settings().portLabels || {};
    const isLocal = (host) => /^(localhost|127\.0\.0\.1|::1|0\.0\.0\.0)$/.test(host);
    const procFor = (f) => isLocal(f.remoteHost) ? listening.find((l) => l.port === f.remotePort) : null;
    fList.innerHTML = '';
    const portCell = (port, host) => {
      const lbl = labels[(isLocal(host) ? '' : host + ':') + port];
      const name = isLocal(host) ? String(port) : `${host}:${port}`;
      return h('span', { class: 'pt-port', title: 'Double-click to set a label' },
        h('span', { class: 'pt-dot' }), lbl ? h('span', { class: 'pt-label' }, lbl) : null, h('span', { class: lbl ? 'pt-num muted' : 'pt-num' }, lbl ? `(${name})` : name));
    };
    const setLabel = async (port, host) => {
      const key = (isLocal(host) ? '' : host + ':') + port;
      const v = await askText(`Label for port ${port}`, labels[key] || '', 'e.g. Web app (leave empty to remove)');
      if (v == null) return;
      const next = { ...(settings().portLabels || {}) };
      if (v) next[key] = v; else delete next[key];
      setHostSettings(S.hk, { portLabels: next });
      renderForwards();
    };
    for (const f of list) {
      const spec = { localPort: f.localPort, remoteHost: f.remoteHost, remotePort: f.remotePort };
      const isSaved = saved.some((x) => sameSpec(x, spec));
      const isCfg = fromConfig.some((x) => sameSpec(x, spec));
      const addr = `localhost:${f.localPort}`;
      const url = `http://${addr}`;
      const pr = procFor(f);
      const row = h('div', { class: 'pt-row' + (f.active ? ' busy' : ''), title: `${addr} → ${f.remoteHost}:${f.remotePort}\n${f.active} open connection(s) · ${f.total} total` },
        portCell(f.remotePort, f.remoteHost),
        h('span', { class: 'pt-addr' },
          h('a', { href: '#', title: 'Open in browser', onclick: (e) => { e.preventDefault(); window.open(url, '_blank'); } }, addr),
          h('span', { class: 'pt-inline' },
            h('button', { class: 'icon-btn', title: 'Copy address', html: icons.copy, onclick: () => { copyText(addr); flash('Copied ' + addr); } }),
            h('button', { class: 'icon-btn', title: 'Open in browser', html: icons.globe, onclick: () => window.open(url, '_blank') }))),
        h('span', { class: 'pt-proc', title: pr ? `${pr.process || '?'}${pr.pid ? ' (pid ' + pr.pid + ')' : ''}` : '' }, pr ? (pr.process || '—') + (pr.pid ? ` ${pr.pid}` : '') : (isLocal(f.remoteHost) ? h('span', { class: 'muted' }, 'not listening') : '')),
        h('span', { class: 'pt-origin' }, isCfg ? 'SSH Config' : isSaved ? 'Auto-start' : 'User Forwarded'),
        h('span', { class: 'pt-acts' },
          isCfg ? null : h('button', { class: 'icon-btn' + (isSaved ? ' on' : ''), title: isSaved ? 'Auto-start on (click to turn off)' : 'Forward again on every connect', html: isSaved ? icons.pinned : icons.pin, onclick: () => {
            setHostSettings(S.hk, { forwards: isSaved ? settings().forwards.filter((x) => !sameSpec(x, spec)) : [...settings().forwards, spec] });
            renderForwards();
          } }),
          h('button', { class: 'icon-btn', title: 'Change local port', html: icons.edit, onclick: async () => {
            const v = await askText(`Local port for ${f.remoteHost}:${f.remotePort}`, String(f.localPort), 'e.g. 8080');
            const lp = parseInt(v, 10);
            if (!lp || lp === f.localPort) return;
            const next = { ...spec, localPort: lp };
            await call('fwd_del', { fwdId: f.id }).catch(() => {});
            S.forwards = S.forwards.filter((x) => !sameSpec(x, spec));
            const ok = await startForward(next, true);
            if (!ok) await startForward(spec, false);
            else if (isSaved) setHostSettings(S.hk, { forwards: [...settings().forwards.filter((x) => !sameSpec(x, spec)), ok] });
          } }),
          h('button', { class: 'icon-btn', title: 'Stop forwarding' + (isSaved ? ' (and turn off auto-start)' : ''), html: icons.close, onclick: async () => {
            await call('fwd_del', { fwdId: f.id }).catch(() => {});
            S.forwards = S.forwards.filter((x) => !sameSpec(x, spec));
            if (isSaved) setHostSettings(S.hk, { forwards: settings().forwards.filter((x) => !sameSpec(x, spec)) });
            renderForwards();
          } })));
      row.querySelector('.pt-port').addEventListener('dblclick', () => setLabel(f.remotePort, f.remoteHost));
      fList.append(row);
    }
    // ports listening on the server that are not forwarded yet
    const free = listening.filter((l) => !list.some((f) => isLocal(f.remoteHost) && f.remotePort === l.port));
    if (free.length) {
      fList.append(h('div', { class: 'pt-sec' }, 'Detected on the server'));
      for (const l of free) {
        const row = h('div', { class: 'pt-row detected', title: `Listening on ${l.host || '*'}:${l.port}` },
          portCell(l.port, 'localhost'),
          h('span', { class: 'pt-addr muted' }, '—'),
          h('span', { class: 'pt-proc' }, (l.process || '—') + (l.pid ? ` ${l.pid}` : '')),
          h('span', { class: 'pt-origin' }, 'Detected'),
          h('span', { class: 'pt-acts' },
            h('button', { class: 'btn sm pt-go', title: `Forward port ${l.port} to this Mac`, onclick: async () => {
              const r = await startForward({ localPort: l.port, remoteHost: 'localhost', remotePort: l.port }, true, true);
              if (r && fAuto.checked) setHostSettings(S.hk, { forwards: [...settings().forwards.filter((x) => !sameSpec(x, r)), r] });
            } }, 'Forward')));
        row.querySelector('.pt-port').addEventListener('dblclick', () => setLabel(l.port, 'localhost'));
        fList.append(row);
      }
    }
    if (!list.length && !free.length) fList.append(h('div', { class: 'pt-empty' }, 'No forwarded ports. Use "Forward a Port" to reach a server port from this Mac.'));
  }
  const fwdTimer = setInterval(() => { if (portsTab.classList.contains('on') && !S.down) renderForwards(); }, 4000);
  cleanups.push(() => clearInterval(fwdTimer));

  // ---------------- view settings ----------------
  function setFs(px) {
    S.fs = Math.max(10, Math.min(24, px));
    store.set('fs', S.fs);
    wsEl.style.setProperty('--fs', S.fs + 'px');
    sFs.textContent = S.fs;
    term.setFontSize(S.fs);
    view.requestMeasure();
  }
  function setWrap(on) {
    S.wrap = on;
    store.set('wrap', on);
    sWrap.classList.toggle('on', on);
    const eff = wrapComp.reconfigure(on ? EditorView.lineWrapping : []);
    for (const t of S.tabs) {
      if (t.kind !== 'text') continue;
      if (t === S.active) view.dispatch({ effects: eff });
      else t.state = t.state.update({ effects: eff }).state;
    }
  }

  // ---------------- git diff tabs ----------------
  async function openDiff({ top, rel, mode, code, untracked }) {
    forceBig = false;
    const key = `diff:${mode}:${top}/${rel}`;
    let t = S.tabs.find((x) => x.path === key);
    if (!t) {
      const full = top + '/' + rel;
      let orig = '', mod = '';
      try {
        if (mode === 'staged') {
          orig = code === 'A' ? '' : (await call('git_show', { top, path: rel })).content;
          mod = code === 'D' ? '' : (await call('git_show', { top, path: rel, ref: 'index' })).content;
        } else {
          orig = untracked ? '' : (await call('git_show', { top, path: rel, ref: 'index' })).content;
          if (code !== 'D') {
            const r = await call('read', { path: full });
            if (r.binary || r.tooLarge) { toast('Can\'t show a diff for this file (binary or too large)', 'error'); return; }
            mod = r.content;
          }
        }
      } catch (e) { toast(e.message, 'error'); return; }
      t = S.tabs.find((x) => x.path === key);
      if (!t) {
        t = { kind: 'diff', path: key, file: full, dirty: false, label: `${basename(rel)} (${mode === 'staged' ? 'Index' : 'Working Tree'})`, orig, mod };
        const mvHost = h('div', { class: 'diff-mv' });
        t.el = h('div', { class: 'diff-view' },
          h('div', { class: 'diff-bar' },
            h('span', { class: 'diff-side' }, mode === 'staged' ? 'HEAD' : (untracked ? '(new file)' : 'Index')),
            h('span', { class: 'diff-path mono' }, rel),
            h('span', { class: 'diff-side' }, mode === 'staged' ? 'Index' : 'Working Tree'),
            code !== 'D' ? h('button', { class: 'icon-btn', title: 'Open file', html: icons.goFile, onclick: () => openFile(full) }) : null),
          mvHost);
        diffHost.append(t.el);
        const i = S.active ? S.tabs.indexOf(S.active) + 1 : S.tabs.length;
        S.tabs.splice(i, 0, t);
        buildDiff(t, mvHost);
      }
    }
    activate(t);
  }

  async function buildDiff(t, host) {
    const desc = LanguageDescription.matchFilename(languages, basename(t.file));
    let lang = [];
    if (desc) { try { lang = await desc.load(); } catch {} }
    if (!S.tabs.includes(t)) return;
    const ext = [basicSetup, oneDark, editorTheme, EditorView.editable.of(false), EditorState.readOnly.of(true), lang, S.wrap ? EditorView.lineWrapping : []];
    t.mv = new MergeView({ a: { doc: t.orig, extensions: ext }, b: { doc: t.mod, extensions: ext }, parent: host,
      collapseUnchanged: { margin: 3, minSize: 6 }, highlightChanges: true, gutter: true });
  }

  // ---------------- quick open ----------------
  async function getFiles() {
    if (S.fileCache && S.fileCache.root === S.root && Date.now() - S.fileCache.at < 60000) return S.fileCache.files;
    const r = await call('files', { path: S.root });
    S.fileCache = { root: S.root, files: r.files, at: Date.now() };
    return r.files;
  }

  let paletteOpen = false;
  async function quickOpen() {
    if (paletteOpen) return;
    paletteOpen = true;
    const input = h('input', { class: 'input', placeholder: 'Search files by name…', spellcheck: 'false' });
    const list = h('div', { class: 'pal-list' }, h('div', { class: 'pal-empty' }, 'Loading file list…'));
    const box = h('div', { class: 'modal palette' }, input, list);
    const ov = h('div', { class: 'overlay' }, box);
    let files = [], items = [], sel = 0;
    const close = () => { ov.remove(); paletteOpen = false; if (S.active?.kind === 'text') view.focus(); };
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    document.body.append(ov);
    input.focus();
    const render = () => {
      const q = input.value.trim();
      if (!q) {
        const recent = S.tabs.map((t) => relTo(S.root, t.path));
        items = [...new Set([...recent, ...files])].slice(0, 80).map((f) => ({ f, idx: [] }));
      } else {
        const scored = [];
        for (const f of files) { const m = fuzzy(q, f); if (m) scored.push({ f, idx: m.idx, s: m.score }); }
        scored.sort((a, b) => b.s - a.s);
        items = scored.slice(0, 80);
      }
      sel = Math.min(sel, Math.max(0, items.length - 1));
      list.innerHTML = '';
      if (!items.length) { list.append(h('div', { class: 'pal-empty' }, files.length ? 'No matching files' : 'No files')); return; }
      items.forEach((it, i) => {
        const b = it.f.lastIndexOf('/') + 1;
        const row = h('div', { class: 'pal-item' + (i === sel ? ' on' : ''), onmousedown: (e) => { e.preventDefault(); pick(i); } },
          h('span', { class: 'ico', html: fileIcon(it.f), style: { width: '14px', height: '14px', display: 'inline-flex', alignSelf: 'center' } }),
          h('span', { class: 'pn', html: hl(it.f.slice(b), it.idx, b) }),
          h('span', { class: 'pd', html: hl(it.f.slice(0, Math.max(0, b - 1)), it.idx, 0) }));
        list.append(row);
      });
      list.children[sel]?.scrollIntoView({ block: 'nearest' });
    };
    const pick = (i) => { const it = items[i]; if (!it) return; close(); openFile(it.f.startsWith('/') ? it.f : join(S.root, it.f)); };
    input.addEventListener('input', () => { sel = 0; render(); });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, items.length - 1); render(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
      else if (e.key === 'Enter') { e.preventDefault(); pick(sel); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    try { files = await getFiles(); } catch (e) { list.innerHTML = ''; list.append(h('div', { class: 'pal-empty' }, e.message)); return; }
    if (paletteOpen) render();
  }

  // ---------------- search in files (modal) ----------------
  const sInput = h('input', { class: 'input', placeholder: 'Search in files — press Enter', spellcheck: 'false' });
  const caseBtn = h('button', { class: 'toggle', title: 'Match case', onclick: () => caseBtn.classList.toggle('on') }, 'Aa');
  const sInfo = h('div', { class: 'muted', style: { fontSize: '12px', padding: '0 14px 6px' } });
  const sRes = h('div', { class: 'sres pal-list' });
  sInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) runSearch(); });
  let searchOv = null;
  function openSearch() {
    if (searchOv) return;
    const box = h('div', { class: 'modal palette search-modal' }, h('div', { class: 'search-row' }, sInput, caseBtn), sInfo, sRes);
    searchOv = h('div', { class: 'overlay' }, box);
    const close = () => { searchOv?.remove(); searchOv = null; document.removeEventListener('keydown', esc1, true); };
    const esc1 = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', esc1, true);
    searchOv.addEventListener('mousedown', (e) => { if (e.target === searchOv) close(); });
    searchOv._close = close;
    document.body.append(searchOv);
    sInput.focus(); sInput.select();
  }
  function searchOpenFile(full, line) { searchOv?._close(); openFile(full, line); }

  async function runSearch() {
    const q = sInput.value;
    if (!q.trim()) return;
    const cs = caseBtn.classList.contains('on');
    sInfo.innerHTML = '<span class="spinner"></span> Searching…';
    sRes.innerHTML = '';
    let r;
    try { r = await call('search', { path: S.root, query: q, case: cs }); } catch (e) { sInfo.textContent = e.message; return; }
    const groups = new Map();
    for (const hit of r.hits) { if (!groups.has(hit.file)) groups.set(hit.file, []); groups.get(hit.file).push(hit); }
    sInfo.textContent = r.hits.length ? `${r.hits.length} result${r.hits.length === 1 ? '' : 's'} in ${groups.size} file${groups.size === 1 ? '' : 's'}${r.hits.length >= 1000 ? ' (showing first 1000)' : ''}` : 'No results';
    for (const [file, hits] of groups) {
      const full = file.startsWith('/') ? file : join(S.root, file);
      const kids = h('div');
      const head = h('div', { class: 'file', title: full, onclick: () => { kids.style.display = kids.style.display ? '' : 'none'; } },
        h('span', { class: 'ico', html: fileIcon(file), style: { width: '14px', height: '14px', display: 'inline-flex', flex: 'none' } }),
        h('span', {}, file), h('span', { class: 'cnt' }, hits.length));
      for (const hit of hits) {
        const text = hit.text.trimStart();
        kids.append(h('div', { class: 'hit', title: text, onclick: () => searchOpenFile(full, hit.line),
          html: `<span class="ln">${hit.line}</span>` + esc(text).replace(new RegExp(esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), cs ? 'g' : 'gi'), (m) => `<b>${m}</b>`) }));
      }
      sRes.append(head, kids);
    }
  }

  // ---------------- global keys ----------------
  function onKey(e) {
    if (document.querySelector('.overlay')) return;
    const k = e.key.toLowerCase();
    const cmd = e.metaKey || (e.ctrlKey && !navigator.platform.toUpperCase().includes('MAC'));
    if (cmd && !e.shiftKey && !e.altKey && k === 's') { e.preventDefault(); save(); }
    else if (cmd && !e.shiftKey && k === 'p') { e.preventDefault(); quickOpen(); }
    else if (cmd && e.shiftKey && k === 'f') { e.preventDefault(); openSearch(); }
    else if (cmd && !e.shiftKey && k === 'b') { e.preventDefault(); toggleSidebar(); }
    else if (e.ctrlKey && (e.key === '`' || e.code === 'Backquote')) { e.preventDefault(); toggleTerm(); }
    else if ((e.altKey && !cmd && e.code === 'KeyW') || (cmd && !e.shiftKey && !e.altKey && k === 'w')) { e.preventDefault(); if (S.active) closeTab(S.active); }
    else if (e.altKey && !cmd && e.code === 'KeyZ') { e.preventDefault(); setWrap(!S.wrap); }
    else if (cmd && e.shiftKey && k === 'm') { e.preventDefault(); toggleMax(); }
    else if (cmd && e.shiftKey && k === 'k') { e.preventDefault(); openClaude('new'); }
    else if (cmd && !e.shiftKey && (e.key === '=' || e.key === '+')) { e.preventDefault(); setFs(S.fs + 1); }
    else if (cmd && !e.shiftKey && e.key === '-') { e.preventDefault(); setFs(S.fs - 1); }
    else if (cmd && !e.shiftKey && e.key === '0') { e.preventDefault(); setFs(13); }
    else if ((cmd && e.altKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) || (e.ctrlKey && e.key === 'Tab')) {
      if (S.tabs.length < 2) return;
      e.preventDefault();
      const dir = e.key === 'ArrowLeft' || (e.key === 'Tab' && e.shiftKey) ? -1 : 1;
      const i = (S.tabs.indexOf(S.active) + dir + S.tabs.length) % S.tabs.length;
      activate(S.tabs[i]);
    }
  }
  window.addEventListener('keydown', onKey, true);
  cleanups.push(() => window.removeEventListener('keydown', onKey, true));

  const onBeforeUnload = (e) => { if (S.tabs.some((t) => t.dirty)) { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', onBeforeUnload);
  cleanups.push(() => window.removeEventListener('beforeunload', onBeforeUnload));

  async function disconnect() {
    const dirty = S.tabs.filter((t) => t.dirty);
    const ok = await confirmBox('Disconnect?', dirty.length ? `Unsaved changes in ${dirty.length} file(s) will be lost:\n${dirty.map((t) => basename(t.path)).join(', ')}` : `Close the connection to ${S.conn.label} and return to the start screen.`, 'Disconnect', dirty.length > 0);
    if (!ok) return;
    teardown();
    onExit();
  }

  function teardown() {
    cleanups.forEach((f) => f());
    reportDirty(0);
    term.disposeAll();
    view.destroy();
    api('disconnect', { id: S.conn.id }).catch(() => {});
  }

  // ---------------- start ----------------
  toggleSidebar(store.get('sidebarOpen', true));
  showSbView(sbView);
  if (sbView !== 'scm') scm.refresh(); // fills the change-count badge
  const scmTimer = setInterval(() => { if (!S.down && !document.hidden) scm.refresh(); }, 20000);
  cleanups.push(() => clearInterval(scmTimer));
  setShowSizes(showSizes);
  renderTree();
  loadSys();
  sysTimer = setInterval(() => { if (!S.down && !document.hidden && sbView === 'files') loadSys(); }, 60000);
  cleanups.push(() => clearInterval(sysTimer));
  renderTabs();
  renderPlaceholder();
  setFs(S.fs);
  // first terminal: start Claude right away if enabled for this host
  const st0 = settings();
  if (st0.claudeMode === 'resume' && st0.resumeSession) openClaude(null, st0.resumeSession);
  else if (st0.claudeMode !== 'off') openClaude(st0.claudeMode === 'resume' ? 'new' : st0.claudeMode);
  else openTerminal(S.root);
  if (!sessions) loadSessions(); // also refreshes the list offered in the host settings
  toggleConvos(convosOpen);
  updateLayout();
  // port forwards: from ~/.ssh/config (LocalForward) + saved for this host
  (async () => {
    const all = [...(S.conn.configForwards || []), ...st0.forwards];
    for (const f of all) if (!S.forwards.some((x) => sameSpec(x, f))) await startForward(f, false);
    renderForwards();
  })();
  // verify remembered root still exists
  call('stat', { path: S.root }).catch(() => { S.root = S.conn.home; renderTree(); });

  return { S, openFile, save, quickOpen, cursorLine: () => view.state.doc.lineAt(view.state.selection.main.head).number }; // exposed for tests
}
