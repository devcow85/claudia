import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { h, icons, basename } from './ui.js';

const theme = {
  background: '#0f0f10', foreground: '#d6d7da', cursor: '#d6d7da', cursorAccent: '#0f0f10',
  selectionBackground: '#5a3a2c', black: '#1e1f22', red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
  blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#c8ccd4', brightBlack: '#5c6370',
  brightRed: '#ff7b86', brightGreen: '#b5e890', brightYellow: '#ffd68a', brightBlue: '#7cc3ff',
  brightMagenta: '#de9bf0', brightCyan: '#7fd4de', brightWhite: '#ffffff',
};

// Keys the app handles globally; xterm must ignore them.
const appKeys = (e) => {
  const k = e.key.toLowerCase();
  if (e.ctrlKey && e.key === '`') return true;
  if (!e.metaKey) return false;
  if (e.shiftKey) return ['f', 'm', 'k', 'e'].includes(k);
  return ['p', 's', 'b', 'w', '=', '+', '-', '0'].includes(k);
};

// Terminals live in groups: each tab is a group. A group is a layout tree, so panes can be
// split right/left/down/up and dragged around freely.
//   node = { leaf: t, w } | { dir: 'row'|'col', kids: [node], w }
export class TerminalPanel {
  constructor(ctx) {
    this.ctx = ctx; // { connId(), root(), onActivate, onAllClosed, onRcUrl }
    this.list = []; // all terminals
    this.groups = [];
    this.active = null; // focused terminal
    this.seq = 0;
    this.tabsEl = h('div', { class: 'ttabs' });
    this.body = h('div', { class: 'terms' });
    this.ro = new ResizeObserver(() => this.fitActive());
    this.ro.observe(this.body);
  }

  get activeGroup() { return this.active ? this.active.group : null; }

  /** opts: {cmd, title, claude, restartCmd, split: true|'right'|'left'|'down'|'up'} */
  create(cwd, opts = {}) {
    const n = ++this.seq;
    const el = h('div', { class: 'term' });
    const inner = h('div', { class: 'term-inner' });
    const t = { n, el, inner, ws: null, ended: false, title: opts.title || `${n}: ${basename(cwd || '~')}`, cwd, cmd: opts.cmd, restartCmd: opts.restartCmd, claude: !!opts.claude, dec: new TextDecoder() };
    const grip = h('span', { class: 'pane-t', title: 'Drag to move this pane' },
      h('span', { class: 't-ico', html: t.claude ? icons.claude : icons.terminal }), h('span', {}, t.title));
    const paneBar = h('div', { class: 'pane-bar' }, grip,
      h('button', { class: 'pane-b', title: 'Split right', html: icons.split, onclick: (e) => { e.stopPropagation(); this.splitFrom(t, 'right'); } }),
      h('button', { class: 'pane-b', title: 'Split down', html: icons.splitDown, onclick: (e) => { e.stopPropagation(); this.splitFrom(t, 'down'); } }),
      h('button', { class: 'pane-b pane-x', title: 'Close pane', html: icons.close, onclick: (e) => { e.stopPropagation(); this.close(t); } }));
    grip.addEventListener('mousedown', (e) => this.startMove(e, t));
    el.append(inner, paneBar);
    const term = new Terminal({
      fontFamily: '"SF Mono", Menlo, Monaco, "D2Coding", monospace',
      fontSize: this.fontSize || 13, lineHeight: 1.15, theme, scrollback: 10000, cursorBlink: true,
      macOptionIsMeta: false, macOptionClickForcesSelection: true, allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((e, uri) => window.open(uri, '_blank')));
    Object.assign(t, { term, fit });
    el.classList.toggle('claude', t.claude);
    el.addEventListener('mousedown', () => { if (this.active !== t) this.focusPane(t); }, true);

    const side = opts.split === true ? 'right' : opts.split;
    const target = side && this.active && this.active.group ? this.active : null;
    if (target) this.insert(t, target, side);
    else {
      const g = this.newGroup();
      t.group = g;
      g.root = { leaf: t, w: 1 };
    }
    t.tab = t.group.tab;
    this.layout(t.group);
    term.open(inner);
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown' && appKeys(e)) return false;
      // ⌘K clears the scrollback like macOS Terminal
      if (e.type === 'keydown' && e.metaKey && e.key.toLowerCase() === 'k') { term.clear(); return false; }
      return true;
    });
    this.list.push(t);
    this.activate(t);
    this.connect(t);
    return t;
  }

  /** a Claude chat pane (graphical) living in the same tab/split layout as terminals.
   *  make(t) must return { el, focus, dispose, reconnect } */
  createChat(cwd, opts, make) {
    const n = ++this.seq;
    const el = h('div', { class: 'term chat' });
    const t = { n, el, ws: null, ended: false, title: opts.title || 'Claude', cwd, claude: true, isChat: true };
    const grip = h('span', { class: 'pane-t', title: 'Drag to move this pane' },
      h('span', { class: 't-ico', html: icons.claude }), h('span', { class: 'pane-title' }, t.title));
    const paneBar = h('div', { class: 'pane-bar' }, grip,
      h('button', { class: 'pane-b', title: 'Split right', html: icons.split, onclick: (e) => { e.stopPropagation(); this.splitFrom(t, 'right'); } }),
      h('button', { class: 'pane-b', title: 'Split down', html: icons.splitDown, onclick: (e) => { e.stopPropagation(); this.splitFrom(t, 'down'); } }),
      h('button', { class: 'pane-b pane-x', title: 'Close pane', html: icons.close, onclick: (e) => { e.stopPropagation(); this.close(t); } }));
    grip.addEventListener('mousedown', (e) => this.startMove(e, t));
    t.chat = make(t);
    el.append(t.chat.el, paneBar);
    // terminal-shaped shims so the shared layout code works unchanged
    t.term = { focus: () => t.chat.focus(), dispose: () => t.chat.dispose(), options: {}, clear() {}, reset() {} };
    t.fit = { fit() {} };
    el.addEventListener('mousedown', () => { if (this.active !== t) this.focusPane(t); }, true);
    const side = opts.split === true ? 'right' : opts.split;
    const target = side && this.active && this.active.group ? this.active : null;
    if (target) this.insert(t, target, side);
    else { const g = this.newGroup(); t.group = g; g.root = { leaf: t, w: 1 }; }
    t.tab = t.group.tab;
    this.layout(t.group);
    this.list.push(t);
    this.activate(t);
    return t;
  }

  setTitle(t, title) {
    t.title = title;
    const pt = t.el.querySelector('.pane-title');
    if (pt) pt.textContent = title;
    this.renderTab(t.group);
  }

  /** open a new pane next to t, same kind of shell in the same folder */
  splitFrom(t, side) {
    this.focusPane(t);
    this.ctx.onSplit ? this.ctx.onSplit(side, t) : this.create(t.cwd, { split: side });
  }

  newGroup() {
    const g = { root: null, el: h('div', { class: 'tgroup' }) };
    g.tab = h('button', { class: 'ttab', onclick: () => this.activate(g.last && this.terms(g).includes(g.last) ? g.last : this.terms(g)[0]) });
    this.body.append(g.el);
    this.tabsEl.append(g.tab);
    this.groups.push(g);
    return g;
  }

  terms(g) {
    const out = [];
    const walk = (n) => { if (!n) return; if (n.leaf) out.push(n.leaf); else n.kids.forEach(walk); };
    walk(g.root);
    return out;
  }

  // find the node holding t and its parent
  locate(g, t) {
    let hit = null;
    const walk = (n, parent) => {
      if (hit || !n) return;
      if (n.leaf === t) { hit = { node: n, parent }; return; }
      if (n.kids) n.kids.forEach((k) => walk(k, n));
    };
    walk(g.root, null);
    return hit;
  }

  // put t next to target on the given side (right/left/down/up)
  insert(t, target, side) {
    const g = target.group;
    t.group = g;
    const dir = side === 'right' || side === 'left' ? 'row' : 'col';
    const after = side === 'right' || side === 'down';
    const { node, parent } = this.locate(g, target);
    const leaf = { leaf: t, w: node.w };
    if (parent && parent.dir === dir) {
      const i = parent.kids.indexOf(node);
      leaf.w = node.w = node.w / 2;
      parent.kids.splice(after ? i + 1 : i, 0, leaf);
    } else {
      const moved = { leaf: target, w: 1 };
      leaf.w = 1;
      const split = { dir, kids: after ? [moved, leaf] : [leaf, moved], w: node.w };
      delete node.leaf;
      Object.assign(node, split);
    }
  }

  // take t out of its group's tree (does not dispose it)
  detach(t) {
    const g = t.group;
    const hit = this.locate(g, t);
    if (!hit) return;
    const { node, parent } = hit;
    if (!parent) { g.root = null; return; }
    const i = parent.kids.indexOf(node);
    parent.kids.splice(i, 1);
    const nb = parent.kids[Math.min(i, parent.kids.length - 1)];
    if (nb) nb.w += node.w;
    if (parent.kids.length === 1) {
      // collapse a split with a single child into that child
      const only = parent.kids[0];
      const w = parent.w;
      for (const k of Object.keys(parent)) delete parent[k];
      Object.assign(parent, only, { w });
    }
  }

  // rebuild a group's DOM from its tree (xterm elements are moved, not recreated)
  layout(g) {
    const build = (n) => {
      if (n.leaf) { n.leaf.el.style.flex = `${n.w} 1 0`; return n.leaf.el; }
      const box = h('div', { class: 'tbox tb-' + n.dir, style: { flex: `${n.w} 1 0` } });
      n.kids.forEach((k, i) => {
        if (i) box.append(this.divider(g, n, i));
        box.append(build(k));
      });
      return box;
    };
    g.el.innerHTML = '';
    if (g.root) g.el.append(build(g.root));
    const count = this.terms(g).length;
    g.el.classList.toggle('multi', count > 1);
    this.renderTab(g);
    requestAnimationFrame(() => this.fitGroup(g));
  }

  renderTab(g) {
    const ts = this.terms(g);
    const first = ts[0];
    if (!first) return;
    g.tab.innerHTML = '';
    g.tab.classList.toggle('claude', ts.some((t) => t.claude));
    g.tab.classList.toggle('ended', ts.every((t) => t.ended));
    g.tab.title = ts.map((t) => t.cmd || t.title).join('\n');
    g.tab.append(...[
      h('span', { class: 't-ico', html: first.claude ? icons.claude : icons.terminal }),
      h('span', { class: 'tl' }, first.title),
      ts.length > 1 ? h('span', { class: 'tsplit-n', title: `${ts.length} panes` }, h('span', { html: icons.split, style: { display: 'inline-flex' } }), ts.length) : null,
      h('span', { class: 'tx', title: ts.length > 1 ? 'Close all panes' : 'Close terminal', onclick: (e) => { e.stopPropagation(); this.closeGroup(g); } }, '×')].filter(Boolean));
  }

  // draggable divider between kids i-1 and i of a split node
  divider(g, n, i) {
    const sp = h('div', { class: 'tsplit ' + (n.dir === 'row' ? 'v' : 'h') });
    const horiz = n.dir === 'row';
    sp.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const prev = sp.previousElementSibling, next = sp.nextElementSibling;
      const size = (el) => (horiz ? el.getBoundingClientRect().width : el.getBoundingClientRect().height);
      const a0 = size(prev), b0 = size(next), p0 = horiz ? e.clientX : e.clientY;
      const ka = n.kids[i - 1], kb = n.kids[i], wsum = ka.w + kb.w;
      sp.classList.add('drag');
      document.body.style.cursor = horiz ? 'col-resize' : 'row-resize';
      const move = (ev) => {
        const d = Math.max(-a0 + 80, Math.min(b0 - 80, (horiz ? ev.clientX : ev.clientY) - p0));
        ka.w = (wsum * (a0 + d)) / (a0 + b0);
        kb.w = wsum - ka.w;
        prev.style.flex = `${ka.w} 1 0`;
        next.style.flex = `${kb.w} 1 0`;
        this.fitGroup(g);
      };
      const up = () => { sp.classList.remove('drag'); document.body.style.cursor = ''; removeEventListener('mousemove', move); removeEventListener('mouseup', up); this.fitGroup(g); };
      addEventListener('mousemove', move);
      addEventListener('mouseup', up);
    });
    sp.addEventListener('dblclick', () => { const w = (n.kids[i - 1].w + n.kids[i].w) / 2; n.kids[i - 1].w = n.kids[i].w = w; this.layout(g); });
    return sp;
  }

  // drag a pane by its title: drop on another pane's edge to dock it there,
  // or on the tab bar to give it its own tab
  startMove(e, t) {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX, y0 = e.clientY;
    let dragging = false, drop = null;
    const ind = h('div', { class: 'drop-ind' });
    const ghost = h('div', { class: 'drag-ghost' }, t.title);
    const clear = () => { ind.remove(); this.tabsEl.classList.remove('drop-here'); };
    const move = (ev) => {
      if (!dragging) {
        if (Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) < 5) return;
        dragging = true;
        document.body.append(ghost);
        document.body.classList.add('pane-dragging');
      }
      ghost.style.left = ev.clientX + 12 + 'px';
      ghost.style.top = ev.clientY + 12 + 'px';
      clear();
      drop = null;
      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      if (under && this.tabsEl.contains(under) && this.terms(t.group).length > 1) {
        this.tabsEl.classList.add('drop-here');
        drop = { tab: true };
        return;
      }
      const pane = under && under.closest('.tgroup.on .term');
      const target = pane && this.list.find((x) => x.el === pane);
      if (!target || target === t) return;
      const r = pane.getBoundingClientRect();
      const fx = (ev.clientX - r.left) / r.width, fy = (ev.clientY - r.top) / r.height;
      const side = [['left', fx], ['right', 1 - fx], ['up', fy], ['down', 1 - fy]].sort((a, b) => a[1] - b[1])[0][0];
      drop = { target, side };
      const half = { left: [0, 0, 50, 100], right: [50, 0, 50, 100], up: [0, 0, 100, 50], down: [0, 50, 100, 50] }[side];
      Object.assign(ind.style, { left: half[0] + '%', top: half[1] + '%', width: half[2] + '%', height: half[3] + '%' });
      pane.append(ind);
    };
    const up = () => {
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      clear();
      ghost.remove();
      document.body.classList.remove('pane-dragging');
      if (!dragging || !drop) return;
      const from = t.group;
      if (drop.tab) {
        this.detach(t);
        const g = this.newGroup();
        t.group = g; t.tab = g.tab;
        g.root = { leaf: t, w: 1 };
        g.el.append(t.el);
        this.layout(from);
        this.layout(g);
      } else {
        this.detach(t);
        this.insert(t, drop.target, drop.side);
        t.tab = t.group.tab;
        this.layout(t.group);
      }
      this.activate(t);
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  }

  connect(t) {
    const enc = new TextEncoder();
    const { cols, rows } = t.term;
    const q = new URLSearchParams({ id: this.ctx.connId(), cols, rows, cwd: t.cwd || '' });
    const ws = new WebSocket(`ws://${location.host}/ws/term?${q}`);
    ws.binaryType = 'arraybuffer';
    t.ws = ws;
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const m = JSON.parse(ev.data);
          if (m.type === 'exit') this.markEnded(t, m.message);
        } catch {}
        return;
      }
      const bytes = new Uint8Array(ev.data);
      t.term.write(bytes);
      // spot the Remote Control session link Claude Code prints (claude.ai/code/...)
      if (t.claude && !t.rcUrl) {
        t.tail = ((t.tail || '') + t.dec.decode(bytes, { stream: true })).slice(-4000);
        const m = t.tail.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, '').match(/https:\/\/claude\.ai\/code[^\s"'<>\x1b\x07]*/);
        if (m) { t.rcUrl = m[0]; this.ctx.onRcUrl && this.ctx.onRcUrl(t); }
      }
      if (t.cmd && !t.cmdSent) {
        t.cmdSent = true;
        setTimeout(() => { if (ws.readyState === 1) ws.send(enc.encode(t.cmd + '\r')); }, 350);
      }
    };
    ws.onclose = () => { if (!t.ended) this.markEnded(t, 'Connection closed'); };
    const send = (d) => { if (ws.readyState === 1) ws.send(enc.encode(d)); };
    t.d1?.dispose(); t.d2?.dispose(); t.d3?.dispose();
    t.d1 = t.term.onData(send);
    t.d2 = t.term.onBinary((d) => { if (ws.readyState === 1) ws.send(Uint8Array.from(d, (c) => c.charCodeAt(0))); });
    t.d3 = t.term.onResize(({ cols, rows }) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'resize', cols, rows })); });
    ws.onopen = () => { this.fitActive(); ws.send(JSON.stringify({ type: 'resize', cols: t.term.cols, rows: t.term.rows })); };
  }

  markEnded(t, msg) {
    if (t.ended) return;
    t.ended = true;
    this.renderTab(t.group);
    t.term.write(`\r\n\x1b[90m[${msg}] — press Enter to start a new shell\x1b[0m\r\n`);
    const d = t.term.onData((s) => {
      if (s === '\r') { d.dispose(); this.restart(t); }
    });
  }

  restart(t) {
    t.ended = false;
    t.cmdSent = false;
    t.rcUrl = null; t.tail = '';
    if (t.restartCmd) t.cmd = t.restartCmd; // e.g. resume the Claude conversation instead of starting a new one
    this.renderTab(t.group);
    t.term.reset();
    this.connect(t);
  }

  // focus a pane inside the visible group (no tab switch)
  focusPane(t) {
    this.active = t;
    t.group.last = t;
    for (const x of this.terms(t.group)) x.el.classList.toggle('on', x === t);
    this.ctx.onActivate && this.ctx.onActivate();
  }

  activate(t) {
    this.active = t;
    t.group.last = t;
    this.ctx.onActivate && this.ctx.onActivate();
    for (const g of this.groups) {
      g.el.classList.toggle('on', g === t.group);
      g.tab.classList.toggle('on', g === t.group);
    }
    for (const x of this.list) x.el.classList.toggle('on', x === t);
    requestAnimationFrame(() => { this.fitActive(); t.term.focus(); });
  }

  fitGroup(g) {
    for (const t of this.terms(g)) {
      if (!t.el.offsetParent) continue;
      try { t.fit.fit(); } catch {}
    }
  }

  fitActive() {
    const g = this.activeGroup;
    if (g) this.fitGroup(g);
  }

  close(t) {
    const g = t.group;
    try { t.ws && t.ws.close(); } catch {}
    t.term.dispose();
    this.detach(t);
    t.el.remove();
    this.list = this.list.filter((x) => x !== t);
    const left = this.terms(g);
    if (!left.length) {
      g.el.remove(); g.tab.remove();
      this.groups = this.groups.filter((x) => x !== g);
    } else this.layout(g);
    if (this.active === t) {
      this.active = null;
      const next = (g.last && left.includes(g.last) ? g.last : left[left.length - 1]) || (this.groups.length && this.terms(this.groups[this.groups.length - 1])[0]);
      if (next) this.activate(next);
      else this.ctx.onAllClosed && this.ctx.onAllClosed();
    } else this.fitActive();
  }

  closeGroup(g) { for (const t of this.terms(g)) this.close(t); }

  setFontSize(px) {
    this.fontSize = px;
    for (const t of this.list) if (!t.isChat) t.term.options.fontSize = px;
    this.fitActive();
  }

  focus() { if (this.active) this.active.term.focus(); }

  // After a reconnect, give dead terminals a fresh shell on the new connection.
  reviveAll() {
    for (const t of this.list) if (t.isChat) t.chat.reconnect(); else if (t.ended) this.restart(t);
  }

  disposeAll() {
    for (const t of [...this.list]) { try { t.ws && t.ws.close(); } catch {} t.term.dispose(); }
    this.ro.disconnect();
    this.list = [];
    this.groups = [];
  }
}
