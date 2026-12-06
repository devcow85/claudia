// Claude chat panel: a graphical front end for the server's Claude Code (stream-json mode),
// laid out like the VS Code extension: messages, tool calls, inline diffs, permission cards.
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { h, icons, basename, contextMenu, copyText, toast, store } from './ui.js';

marked.setOptions({ gfm: true, breaks: false });
const md = (text) => {
  const el = h('div', { class: 'cc-md' });
  el.innerHTML = DOMPurify.sanitize(marked.parse(text || ''), { USE_PROFILES: { html: true } });
  for (const a of el.querySelectorAll('a')) { a.target = '_blank'; a.rel = 'noopener'; }
  for (const pre of el.querySelectorAll('pre')) {
    const code = pre.textContent;
    pre.append(h('button', { class: 'cc-copy', title: 'Copy', html: icons.copy, onclick: () => { copyText(code); toast('Copied'); } }));
  }
  return el;
};

export const MODES = [
  { id: 'default', label: 'Ask before edits', icon: 'shield' },
  { id: 'acceptEdits', label: 'Edit automatically', icon: 'edit' },
  { id: 'plan', label: 'Plan mode', icon: 'plan' },
  { id: 'bypassPermissions', label: 'Bypass permissions', icon: 'warn' },
];
const modeOf = (id) => MODES.find((m) => m.id === id) || MODES[0];
const ci = (name) => `<span class="codicon codicon-${name}"></span>`;
const modeIcon = { shield: ci('shield'), edit: ci('edit'), plan: ci('checklist'), warn: ci('warning') };

// short one-line summary of a tool call
function toolSummary(name, input = {}, cwd = '') {
  const rel = (p) => (p && cwd && p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p || '');
  switch (name) {
    case 'Read': return rel(input.file_path) + (input.offset ? ` (from line ${input.offset})` : '');
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit': return rel(input.file_path || input.notebook_path);
    case 'Bash': return input.description || input.command || '';
    case 'Glob': return input.pattern + (input.path ? ` in ${rel(input.path)}` : '');
    case 'Grep': return `"${input.pattern}"` + (input.path ? ` in ${rel(input.path)}` : '');
    case 'WebFetch': return input.url || '';
    case 'WebSearch': return input.query || '';
    case 'Task': case 'Agent': return input.description || '';
    case 'TodoWrite': return `${(input.todos || []).length} items`;
    default: {
      const v = Object.values(input).find((x) => typeof x === 'string');
      return v ? String(v).slice(0, 120) : '';
    }
  }
}
const toolLabel = (name) => ({ Read: 'Read', Edit: 'Edit', MultiEdit: 'Edit', Write: 'Write', Bash: 'Bash', Glob: 'Search files', Grep: 'Search', WebFetch: 'Fetch', WebSearch: 'Web search', Task: 'Agent', Agent: 'Agent', TodoWrite: 'Update todos', ExitPlanMode: 'Plan', AskUserQuestion: 'Question', NotebookEdit: 'Edit notebook' }[name] || name.replace(/^mcp__([^_]+)__/, '$1: '));

// simple line diff (LCS) for inline edit previews
function lineDiff(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  if (A.length * B.length > 250000) return [...A.map((t) => ['-', t]), ...B.map((t) => ['+', t])];
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push([' ', A[i]]); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(['-', A[i++]]); else out.push(['+', B[j++]]);
  }
  while (i < n) out.push(['-', A[i++]]);
  while (j < m) out.push(['+', B[j++]]);
  return out;
}
function diffView(pairs) {
  const box = h('div', { class: 'cc-diff' });
  for (const { old_string: o = '', new_string: n = '' } of pairs) {
    let rows = lineDiff(o, n);
    // fold long unchanged runs
    const keep = rows.map((r, k) => r[0] !== ' ' || rows.slice(Math.max(0, k - 2), k + 3).some((x) => x[0] !== ' '));
    let skipped = 0;
    for (let k = 0; k < rows.length; k++) {
      if (!keep[k]) { skipped++; continue; }
      if (skipped) { box.append(h('div', { class: 'cc-dl fold' }, `⋯ ${skipped} unchanged line${skipped > 1 ? 's' : ''}`)); skipped = 0; }
      const [t, s] = rows[k];
      box.append(h('div', { class: 'cc-dl ' + (t === '+' ? 'add' : t === '-' ? 'del' : '') }, h('span', { class: 'cc-sign' }, t === ' ' ? '' : t), s || ' '));
    }
    if (skipped) box.append(h('div', { class: 'cc-dl fold' }, `⋯ ${skipped} unchanged line${skipped > 1 ? 's' : ''}`));
    if (pairs.length > 1) box.append(h('div', { class: 'cc-dsep' }));
  }
  return box;
}
function editPairs(name, input) {
  if (name === 'Edit') return [{ old_string: input.old_string, new_string: input.new_string }];
  if (name === 'MultiEdit') return input.edits || [];
  if (name === 'Write') return [{ old_string: '', new_string: input.content || '' }];
  return null;
}
const resultText = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x.type === 'text' ? x.text : x.type === 'image' ? '[image]' : '')).join('\n') : c == null ? '' : JSON.stringify(c, null, 2));

/**
 * ctx: { connId(), cwd, cmd, model, mode, resume, cont, files(), openFile(path), onTitle(t), onBusy(b), onSession(id), onMode(m) }
 */
export function createChat(ctx) {
  const S = { ws: null, sid: ctx.resume || null, busy: false, mode: ctx.mode || 'default', model: ctx.model || '', ended: false,
    reqSeq: 0, pending: new Map(), tools: new Map(), turns: new Map(), commands: [], models: [], stderr: '', title: '', images: [], started: false, cwd: ctx.cwd };
  const log = h('div', { class: 'cc-log' });
  const scroller = h('div', { class: 'cc-scroll' }, log);
  const asks = h('div', { class: 'cc-asks' });
  const input = h('textarea', { class: 'cc-input', rows: 1, placeholder: 'Ask Claude to edit, explain or run something…   @ files · / commands', spellcheck: 'false' });
  const thumbs = h('div', { class: 'cc-thumbs' });
  const modeBtn = h('button', { class: 'cc-tb cc-mode', title: 'Permission mode (⇧Tab)', onclick: (e) => modeMenu(e) });
  const modelBtn = h('button', { class: 'cc-tb cc-model', title: 'Model', onclick: (e) => modelMenu(e) });
  const sendBtn = h('button', { class: 'cc-send', title: 'Send (Enter)', html: ci('arrow-up'), onclick: () => submit() });
  const stopBtn = h('button', { class: 'cc-stop', title: 'Stop (Esc)', html: ci('debug-stop'), onclick: () => interrupt() });
  const status = h('div', { class: 'cc-status' });
  const box = h('div', { class: 'cc-box' }, thumbs, input,
    h('div', { class: 'cc-bar' }, modeBtn,
      h('button', { class: 'cc-tb', title: 'Mention a file (@)', html: ci('mention'), onclick: () => { insertAtCursor('@'); suggest(); } }),
      h('button', { class: 'cc-tb', title: 'Commands (/)', html: ci('symbol-namespace'), onclick: () => { if (!input.value.startsWith('/')) { input.value = '/' + input.value; } input.focus(); input.setSelectionRange(1, 1); suggest(); } }),
      h('span', { class: 'sp' }), modelBtn, stopBtn, sendBtn));
  const pop = h('div', { class: 'cc-pop', style: { display: 'none' } });
  const el = h('div', { class: 'cc' }, scroller, h('div', { class: 'cc-foot' }, asks, status, h('div', { class: 'cc-boxwrap' }, pop, box)));
  const empty = h('div', { class: 'cc-empty' },
    h('div', { class: 'cc-empty-ico', html: icons.claude }),
    h('div', { class: 'cc-empty-t' }, 'What should we work on?'),
    h('div', { class: 'cc-empty-s' }, 'Claude Code runs on the server in ', h('code', {}, ctx.cwd || '~'), '. Mention files with @, run commands with /.'));
  log.append(empty);

  // ---------- helpers ----------
  let stick = true;
  scroller.addEventListener('scroll', () => { stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40; });
  const scroll = (force) => { if (force || stick) requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; }); };
  const setBusy = (b) => {
    S.busy = b;
    el.classList.toggle('busy', b);
    ctx.onBusy && ctx.onBusy(b);
    renderStatus();
  };
  let busySince = 0, tick = null;
  function renderStatus() {
    clearInterval(tick);
    status.innerHTML = '';
    if (S.ended) { status.append(h('span', { class: 'cc-st-off' }, 'Session ended'), h('button', { class: 'cc-link', onclick: () => restart() }, 'Restart')); return; }
    if (!S.busy) return;
    if (!busySince) busySince = Date.now();
    const t = h('span', { class: 'cc-st-time' });
    const upd = () => { t.textContent = `${Math.round((Date.now() - busySince) / 1000)}s · Esc to stop`; };
    upd();
    tick = setInterval(upd, 1000);
    status.append(h('span', { class: 'cc-spin' }), h('span', { class: 'cc-st-word' }, S.waiting ? 'Waiting for you' : 'Working'), t);
  }
  const send = (obj) => { if (S.ws && S.ws.readyState === 1) { S.ws.send(JSON.stringify(obj)); return true; } return false; };
  const control = (request) => new Promise((resolve, reject) => {
    const id = 'claudia-' + ++S.reqSeq;
    S.pending.set(id, { resolve, reject });
    if (!send({ type: 'control_request', request_id: id, request })) { S.pending.delete(id); reject(new Error('Not connected')); }
    setTimeout(() => { if (S.pending.has(id)) { S.pending.delete(id); reject(new Error('timeout')); } }, 20000);
  });
  function renderMode() {
    const m = modeOf(S.mode);
    modeBtn.innerHTML = '';
    modeBtn.append(h('span', { html: modeIcon[m.icon] }), h('span', {}, m.label));
    modeBtn.className = 'cc-tb cc-mode m-' + m.id;
  }
  function renderModel() {
    const m = S.models.find((x) => x.value === S.model) || (!S.model && S.models.find((x) => x.value === 'default'));
    modelBtn.textContent = m ? m.displayName : S.model ? S.model : 'Default model';
  }
  async function setMode(id) {
    S.mode = id;
    renderMode();
    ctx.onMode && ctx.onMode(id);
    if (S.started) control({ subtype: 'set_permission_mode', mode: id }).catch(() => {});
  }
  function modeMenu(e) {
    const r = e.currentTarget.getBoundingClientRect();
    contextMenu(r.left, r.top - 8 - MODES.length * 30, MODES.map((m) => ({ label: (m.id === S.mode ? '✓ ' : '   ') + m.label, action: () => setMode(m.id) })));
  }
  function modelMenu(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const list = S.models.length ? S.models : [{ value: '', displayName: 'Default model' }];
    contextMenu(r.left - 60, r.top - 8 - list.length * 30, list.map((m) => ({ label: (m.value === S.model || (!S.model && m.value === 'default') ? '✓ ' : '   ') + m.displayName + (m.description ? ' — ' + m.description.slice(0, 40) : ''), action: () => {
      S.model = m.value;
      renderModel();
      store.set('chatModel', m.value);
      if (S.started) control({ subtype: 'set_model', model: m.value || null }).catch(() => {});
    } })));
  }

  // ---------- connection ----------
  function connect() {
    S.ended = false;
    S.stderr = '';
    const q = new URLSearchParams({ id: ctx.connId(), cwd: ctx.cwd || '', cmd: ctx.cmd || 'claude', mode: S.mode });
    if (S.model) q.set('model', S.model);
    if (S.sid) q.set('resume', S.sid);
    else if (ctx.cont) q.set('continue', '1');
    const ws = new WebSocket(`ws://${location.host}/ws/chat?${q}`);
    S.ws = ws;
    ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } onMsg(m); };
    ws.onclose = () => { if (S.ws === ws) ended(); };
    ws.onopen = () => {
      control({ subtype: 'initialize' }).then((r) => {
        S.commands = (r && r.commands) || [];
        S.models = (r && r.models) || [];
        S.started = true;
        renderModel();
      }).catch(() => { S.started = true; });
    };
    renderStatus();
  }
  function ended() {
    if (S.ended) return;
    S.ended = true;
    S.started = false;
    S.ws = null;
    for (const p of S.pending.values()) p.reject(new Error('ended'));
    S.pending.clear();
    asks.innerHTML = '';
    S.waiting = false;
    busySince = 0;
    setBusy(false);
  }
  function restart() {
    try { S.ws && S.ws.close(); } catch {}
    S.ws = null;
    connect();
  }

  // ---------- incoming ----------
  function onMsg(m) {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          S.sid = m.session_id || S.sid;
          ctx.onSession && ctx.onSession(S.sid);
          if (m.model && !S.model) { modelBtn.textContent = m.model; }
          if (m.permissionMode && m.permissionMode !== S.mode) { S.mode = m.permissionMode; renderMode(); }
          if (Array.isArray(m.slash_commands) && !S.commands.length) S.commands = m.slash_commands.map((n) => ({ name: n, description: '' }));
        } else if (m.subtype === 'compact_boundary') {
          log.append(h('div', { class: 'cc-divider' }, 'Conversation compacted'));
        }
        break;
      case 'stream_event': onStream(m); break;
      case 'assistant': onAssistant(m); break;
      case 'user': onUser(m); break;
      case 'result': onResult(m); break;
      case 'control_request': onControlRequest(m); break;
      case 'control_response': {
        const r = m.response || {};
        const p = S.pending.get(r.request_id);
        if (p) { S.pending.delete(r.request_id); r.subtype === 'error' ? p.reject(new Error(r.error)) : p.resolve(r.response || {}); }
        break;
      }
      case 'control_cancel_request': {
        const card = asks.querySelector(`[data-req="${CSS.escape(m.request_id || '')}"]`);
        if (card) card.remove();
        S.waiting = !!asks.childElementCount;
        renderStatus();
        break;
      }
      case '_stderr': S.stderr = (S.stderr + m.text).slice(-4000); break;
      case '_exit':
        if (m.code && !S.gotResult) {
          const tail = S.stderr.trim().split('\n').slice(-6).join('\n');
          log.append(h('div', { class: 'cc-err' },
            h('div', { class: 'cc-err-t' }, /not found|No such file/.test(tail) ? 'Claude Code was not found on the server' : 'Claude stopped unexpectedly'),
            tail ? h('pre', {}, tail) : null,
            m.message ? h('div', {}, m.message) : null,
            h('div', { class: 'cc-err-h' }, 'Check the Claude command in this server\'s settings (gear on the home screen), or install Claude Code on the server.')));
          scroll(true);
        }
        ended();
        break;
    }
  }

  // turn = one assistant message (keyed by message id)
  function turnFor(id) {
    let t = S.turns.get(id);
    if (!t) {
      empty.remove();
      t = { id, el: h('div', { class: 'cc-turn' }), blocks: new Map() };
      S.turns.set(id, t);
      log.append(t.el);
    }
    return t;
  }
  function textBlock(t, key) {
    let b = t.blocks.get(key);
    if (!b) { b = { kind: 'text', text: '', el: h('div', { class: 'cc-text' }) }; t.blocks.set(key, b); t.el.append(b.el); }
    return b;
  }
  let renderTimer = null;
  const dirtyText = new Set();
  function renderTextSoon(b) {
    dirtyText.add(b);
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      for (const x of dirtyText) { x.el.innerHTML = ''; x.el.append(md(x.text)); }
      dirtyText.clear();
      scroll();
    }, 60);
  }
  function onStream(m) {
    const e = m.event || {};
    if (m.parent_tool_use_id) return; // sub-agent internals: shown on the Agent card only
    if (e.type === 'message_start') { S.curMsg = e.message && e.message.id; turnFor(S.curMsg); return; }
    if (!S.curMsg) return;
    const t = turnFor(S.curMsg);
    if (e.type === 'content_block_start') {
      const cb = e.content_block || {};
      if (cb.type === 'text') textBlock(t, 'i' + e.index);
      else if (cb.type === 'thinking') thinkingBlock(t, 'i' + e.index);
      else if (cb.type === 'tool_use') toolCard(t, cb.id, cb.name, {}, true);
    } else if (e.type === 'content_block_delta') {
      const d = e.delta || {};
      if (d.type === 'text_delta') { const b = textBlock(t, 'i' + e.index); b.text += d.text; b.streamed = true; renderTextSoon(b); }
      else if (d.type === 'thinking_delta') { const b = thinkingBlock(t, 'i' + e.index); b.text += d.thinking; b.body.textContent = b.text; }
    }
  }
  function thinkingBlock(t, key) {
    let b = t.blocks.get(key);
    if (!b) {
      const body = h('div', { class: 'cc-think-b' });
      const el = h('details', { class: 'cc-think' }, h('summary', {}, 'Thinking'), body);
      b = { kind: 'thinking', text: '', el, body };
      t.blocks.set(key, b);
      t.el.append(el);
    }
    return b;
  }
  function onAssistant(m) {
    if (m.parent_tool_use_id) { subAgentProgress(m); return; }
    const msg = m.message || {};
    const t = turnFor(msg.id || 'm' + Math.random());
    const content = Array.isArray(msg.content) ? msg.content : [];
    // the final message replaces streamed text blocks with the authoritative text
    let ti = 0;
    for (const c of content) {
      if (c.type === 'text') {
        const streamed = [...t.blocks.entries()].filter(([k, b]) => b.kind === 'text' && b.streamed && !b.final);
        let b = streamed[0] ? streamed[0][1] : null;
        if (!b) b = textBlock(t, 'f' + ti++ + ':' + t.blocks.size);
        b.text = c.text;
        b.final = true;
        b.el.innerHTML = '';
        b.el.append(md(c.text));
      } else if (c.type === 'thinking') {
        const ex = [...t.blocks.values()].find((b) => b.kind === 'thinking' && !b.final);
        const b = ex || thinkingBlock(t, 'th' + t.blocks.size);
        b.text = c.thinking || b.text;
        b.body.textContent = b.text;
        b.final = true;
      } else if (c.type === 'tool_use') {
        toolCard(t, c.id, c.name, c.input || {}, false);
      }
    }
    if (msg.stop_reason === 'max_tokens') t.el.append(h('div', { class: 'cc-note' }, 'Response was cut off (output limit).'));
    scroll();
  }
  function subAgentProgress(m) {
    const card = S.tools.get(m.parent_tool_use_id);
    if (!card) return;
    for (const c of (m.message && m.message.content) || []) {
      if (c.type === 'tool_use') {
        card.sub = (card.sub || 0) + 1;
        card.subEl.textContent = `${card.sub} step${card.sub > 1 ? 's' : ''} · ${toolLabel(c.name)} ${toolSummary(c.name, c.input, S.cwd)}`.slice(0, 140);
      }
    }
  }

  // ---------- tool cards ----------
  function toolCard(t, id, name, input, partial) {
    let c = S.tools.get(id);
    if (!c) {
      const dot = h('span', { class: 'cc-dot run' });
      const label = h('span', { class: 'cc-tl' }, toolLabel(name));
      const sum = h('span', { class: 'cc-ts' });
      const head = h('div', { class: 'cc-th' }, dot, label, sum);
      const body = h('div', { class: 'cc-tb-body' });
      const subEl = h('div', { class: 'cc-sub' });
      const el = h('div', { class: 'cc-tool t-' + name }, head, subEl, body);
      c = { id, name, input, el, dot, label, sum, head, body, subEl, done: false };
      head.addEventListener('click', () => { el.classList.toggle('open'); });
      S.tools.set(id, c);
      if (t) t.el.append(el);
      else log.append(el);
    }
    if (!partial) { c.input = input; renderTool(c); }
    return c;
  }
  function renderTool(c) {
    const { name, input } = c;
    c.sum.textContent = toolSummary(name, input, S.cwd);
    c.body.innerHTML = '';
    const pairs = editPairs(name, input);
    const path = input.file_path || input.notebook_path;
    if (path) {
      c.sum.classList.add('cc-file');
      c.sum.title = 'Open ' + path;
      c.sum.onclick = (e) => { e.stopPropagation(); ctx.openFile && ctx.openFile(path); };
    }
    if (pairs) {
      c.el.classList.add('open', 'has-diff');
      const add = pairs.reduce((n, p) => n + lineDiff(p.old_string || '', p.new_string || '').filter((r) => r[0] === '+').length, 0);
      const del = pairs.reduce((n, p) => n + lineDiff(p.old_string || '', p.new_string || '').filter((r) => r[0] === '-').length, 0);
      c.label.append(h('span', { class: 'cc-cnt' }, h('span', { class: 'add' }, '+' + add), h('span', { class: 'del' }, '−' + del)));
      c.body.append(diffView(pairs));
    } else if (name === 'Bash') {
      c.body.append(h('pre', { class: 'cc-cmd' }, '$ ' + (input.command || '')));
    } else if (name === 'TodoWrite') {
      c.el.classList.add('open');
      c.body.append(h('div', { class: 'cc-todos' }, (input.todos || []).map((td) => h('div', { class: 'cc-todo ' + td.status },
        h('span', { html: td.status === 'completed' ? ci('pass-filled') : td.status === 'in_progress' ? ci('circle-large-filled') : ci('circle-large-outline') }),
        h('span', {}, td.status === 'in_progress' && td.activeForm ? td.activeForm : td.content)))));
    } else if (name === 'ExitPlanMode') {
      c.el.classList.add('open');
      c.body.append(md(input.plan || ''));
    } else if (name === 'AskUserQuestion') {
      c.sum.textContent = (input.questions || []).map((q) => q.question).join(' · ');
    } else if (Object.keys(input).length) {
      c.body.append(h('pre', { class: 'cc-json' }, JSON.stringify(input, null, 2).slice(0, 4000)));
    }
    if (c.result != null) renderResult(c);
  }
  function renderResult(c) {
    c.body.querySelector('.cc-out')?.remove();
    const txt = resultText(c.result).replace(/<\/?(tool_use_error|system-reminder)>/g, '');
    if (c.name === 'AskUserQuestion' && !c.isError) { c.body.append(h('div', { class: 'cc-out plain' }, txt.slice(0, 600))); return; }
    if (editPairs(c.name, c.input) && !c.isError) return;
    if (c.name === 'TodoWrite' || c.name === 'ExitPlanMode') { if (c.isError) c.body.append(h('div', { class: 'cc-out err' }, txt.slice(0, 2000))); return; }
    if (!txt.trim()) return;
    const lines = txt.split('\n');
    const pre = h('pre', { class: 'cc-out' + (c.isError ? ' err' : '') }, lines.length > 40 ? lines.slice(0, 40).join('\n') + `\n… ${lines.length - 40} more lines` : txt.slice(0, 20000));
    c.body.append(pre);
    if (c.name === 'Read') c.sum.textContent = toolSummary(c.name, c.input, S.cwd) + ` · ${lines.length} lines`;
  }
  function onUser(m) {
    const content = m.message && Array.isArray(m.message.content) ? m.message.content : [];
    for (const b of content) {
      if (b.type !== 'tool_result') continue;
      const c = S.tools.get(b.tool_use_id);
      if (!c) continue;
      c.done = true;
      c.isError = !!b.is_error;
      c.result = b.content;
      c.dot.className = 'cc-dot ' + (c.isError ? 'err' : 'ok');
      if (c.isError && /denied|rejected|doesn't want|did not approve/i.test(resultText(b.content))) { c.dot.className = 'cc-dot no'; c.el.classList.add('denied'); }
      renderResult(c);
    }
    scroll();
  }
  function onResult(m) {
    S.gotResult = true;
    S.sid = m.session_id || S.sid;
    ctx.onSession && ctx.onSession(S.sid);
    for (const c of S.tools.values()) if (!c.done) { c.done = true; c.dot.className = 'cc-dot ' + (m.subtype === 'success' ? 'ok' : 'no'); }
    if (m.subtype && m.subtype !== 'success') {
      const why = { error_max_turns: 'Stopped: reached the turn limit.', error_during_execution: S.interrupted ? 'Interrupted.' : 'Stopped because of an error.' }[m.subtype] || 'Stopped: ' + m.subtype;
      log.append(h('div', { class: S.interrupted ? 'cc-note' : 'cc-err' }, why));
    } else if (m.is_error && m.result) {
      log.append(h('div', { class: 'cc-err' }, m.result));
    }
    const secs = m.duration_ms ? (m.duration_ms / 1000).toFixed(m.duration_ms < 10000 ? 1 : 0) + 's' : '';
    if (secs) log.append(h('div', { class: 'cc-meta' }, [secs, m.num_turns > 1 ? `${m.num_turns} turns` : '', m.total_cost_usd ? '$' + m.total_cost_usd.toFixed(m.total_cost_usd < 0.1 ? 3 : 2) : ''].filter(Boolean).join(' · ')));
    S.interrupted = false;
    busySince = 0;
    setBusy(false);
    scroll();
  }

  // ---------- permission / question cards ----------
  function respond(reqId, response) {
    send({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response } });
  }
  function onControlRequest(m) {
    const req = m.request || {};
    if (req.subtype !== 'can_use_tool') {
      send({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `Claudia does not support ${req.subtype} yet` } });
      return;
    }
    const name = req.tool_name, tin = req.input || {};
    const toolId = req.tool_use_id;
    const card = toolId ? S.tools.get(toolId) : null;
    if (card) card.dot.className = 'cc-dot wait';
    S.waiting = true;
    renderStatus();
    const done = () => { cardEl.remove(); S.waiting = !!asks.childElementCount; renderStatus(); if (card && card.dot.className.includes('wait')) card.dot.className = 'cc-dot run'; input.focus(); };
    const allow = (extra = {}) => { respond(m.request_id, { behavior: 'allow', updatedInput: extra.updatedInput || tin, ...(extra.updatedPermissions ? { updatedPermissions: extra.updatedPermissions } : {}), toolUseID: toolId }); done(); };
    const deny = (message) => { respond(m.request_id, { behavior: 'deny', message: message || 'The user declined this action.', toolUseID: toolId }); if (card) { card.dot.className = 'cc-dot no'; card.el.classList.add('denied'); } done(); };
    let cardEl;
    if (name === 'AskUserQuestion') cardEl = questionCard(tin, allow, deny);
    else if (name === 'ExitPlanMode') cardEl = planCard(tin, allow, deny);
    else cardEl = permissionCard(name, tin, req, allow, deny);
    cardEl.dataset.req = m.request_id;
    asks.append(cardEl);
    scroll(true);
    const first = cardEl.querySelector('.cc-opt');
    first && setTimeout(() => first.focus(), 30);
  }
  function optList(opts) {
    const list = h('div', { class: 'cc-opts' });
    opts.forEach((o, i) => {
      if (!o) return;
      const b = h('button', { class: 'cc-opt' + (o.kind ? ' ' + o.kind : ''), onclick: o.action }, h('span', { class: 'cc-key' }, String(i + 1)), h('span', {}, o.label));
      list.append(b);
    });
    list.addEventListener('keydown', (e) => {
      const btns = [...list.querySelectorAll('.cc-opt')];
      const k = btns.indexOf(document.activeElement);
      if (/^[1-9]$/.test(e.key) && btns[+e.key - 1]) { e.preventDefault(); btns[+e.key - 1].click(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); btns[(k + 1) % btns.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); btns[(k - 1 + btns.length) % btns.length].focus(); }
    });
    return list;
  }
  function permissionCard(name, input, req, allow, deny) {
    const isEdit = !!editPairs(name, input);
    const what = name === 'Bash' ? 'run this command' : isEdit ? (name === 'Write' ? 'create ' : 'make this edit to ') + basename(input.file_path || '') : `use ${toolLabel(name)}`;
    const preview = isEdit ? diffView(editPairs(name, input)) : name === 'Bash' ? h('pre', { class: 'cc-cmd' }, '$ ' + input.command) : h('pre', { class: 'cc-json' }, JSON.stringify(input, null, 2).slice(0, 2000));
    const why = h('input', { class: 'cc-why', placeholder: 'Or tell Claude what to do instead, then press Enter' });
    why.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); deny(why.value.trim() ? 'The user declined and said: ' + why.value.trim() : ''); } });
    const sugg = Array.isArray(req.permission_suggestions) && req.permission_suggestions.length ? req.permission_suggestions : null;
    return h('div', { class: 'cc-ask' },
      h('div', { class: 'cc-ask-t' }, h('span', { html: ci('shield') }), `Allow Claude to ${what}?`),
      input.description && name === 'Bash' ? h('div', { class: 'cc-ask-s' }, input.description) : null,
      req.decision_reason ? h('div', { class: 'cc-ask-s' }, req.decision_reason) : null,
      h('div', { class: 'cc-ask-prev' }, preview),
      optList([
        { label: 'Yes', action: () => allow(), kind: 'primary' },
        isEdit ? { label: 'Yes, and edit automatically from now on', action: () => { allow(); setMode('acceptEdits'); } }
          : sugg ? { label: 'Yes, and don\'t ask again for this' + (name === 'Bash' ? ' command' : ''), action: () => allow({ updatedPermissions: sugg }) } : null,
        { label: 'No', action: () => deny(why.value.trim() ? 'The user declined and said: ' + why.value.trim() : '') },
      ]),
      why);
  }
  function questionCard(input, allow, deny) {
    const qs = input.questions || [];
    const answers = {};
    const wrap = h('div', { class: 'cc-ask cc-q' });
    const submitBtn = h('button', { class: 'btn sm primary', onclick: () => allow({ updatedInput: { ...input, answers } }) }, 'Submit');
    const check = () => { submitBtn.disabled = qs.some((q) => !answers[q.question]); };
    for (const q of qs) {
      const other = h('input', { class: 'cc-why', placeholder: 'Other…' });
      const opts = h('div', { class: 'cc-qopts' });
      const pick = (label, btn) => {
        if (q.multiSelect) {
          const cur = new Set((answers[q.question] || '').split(', ').filter(Boolean));
          cur.has(label) ? cur.delete(label) : cur.add(label);
          answers[q.question] = [...cur].join(', ');
          btn.classList.toggle('on');
        } else {
          answers[q.question] = label;
          for (const x of opts.children) x.classList.toggle('on', x === btn);
          if (qs.length === 1) { allow({ updatedInput: { ...input, answers } }); return; }
        }
        check();
      };
      (q.options || []).forEach((o) => {
        const b = h('button', { class: 'cc-qopt', title: o.description || '' }, h('b', {}, o.label), o.description ? h('span', {}, o.description) : null);
        b.onclick = () => pick(o.label, b);
        opts.append(b);
      });
      other.addEventListener('keydown', (e) => { if (e.key === 'Enter' && other.value.trim() && !e.isComposing) { answers[q.question] = other.value.trim(); if (qs.length === 1) allow({ updatedInput: { ...input, answers } }); else check(); } });
      wrap.append(h('div', { class: 'cc-ask-t' }, h('span', { html: ci('question') }), q.header ? h('span', { class: 'cc-chip' }, q.header) : null, q.question), opts, other);
    }
    wrap.append(h('div', { class: 'cc-ask-foot' }, qs.length > 1 ? submitBtn : null, h('button', { class: 'btn sm', onclick: () => deny('The user skipped the question.') }, 'Skip')));
    check();
    return wrap;
  }
  function planCard(input, allow, deny) {
    const why = h('input', { class: 'cc-why', placeholder: 'Tell Claude what to change in the plan, then press Enter' });
    why.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); deny(why.value.trim() ? 'Keep planning. Feedback: ' + why.value.trim() : 'Keep planning.'); } });
    return h('div', { class: 'cc-ask' },
      h('div', { class: 'cc-ask-t' }, h('span', { html: ci('checklist') }), 'Ready to code? Here is Claude\'s plan:'),
      h('div', { class: 'cc-ask-prev cc-plan' }, md(input.plan || '')),
      optList([
        { label: 'Yes, and edit automatically', kind: 'primary', action: () => { allow(); setMode('acceptEdits'); } },
        { label: 'Yes, and ask before edits', action: () => { allow(); setMode('default'); } },
        { label: 'No, keep planning', action: () => deny(why.value.trim() ? 'Keep planning. Feedback: ' + why.value.trim() : 'Keep planning.') },
      ]),
      why);
  }

  // ---------- sending ----------
  function addUserBubble(text, images = [], replay = false) {
    empty.remove();
    const bub = h('div', { class: 'cc-user' + (replay ? ' old' : '') });
    if (images.length) bub.append(h('div', { class: 'cc-uimgs' }, images.map((im) => h('img', { src: im.url || `data:${im.media_type};base64,${im.data}` }))));
    const body = h('div', { class: 'cc-utext' });
    // highlight @mentions
    for (const part of text.split(/(@[^\s]+)/)) body.append(/^@\S+/.test(part) ? h('span', { class: 'cc-mention' }, part) : part);
    bub.append(body);
    log.append(bub);
    if (!S.title && text.trim()) { S.title = text.trim().replace(/\s+/g, ' ').slice(0, 40); ctx.onTitle && ctx.onTitle(S.title); }
  }
  function submit() {
    const text = input.value.replace(/\s+$/, '');
    if (!text && !S.images.length) return;
    if (S.ended || !S.ws) { connect(); setTimeout(() => submit(), 500); return; }
    if (S.ws.readyState !== 1) { setTimeout(() => submit(), 300); return; }
    const content = [];
    for (const im of S.images) content.push({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } });
    if (text) content.push({ type: 'text', text });
    send({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: S.sid || '' });
    addUserBubble(text, S.images);
    input.value = '';
    S.images = [];
    renderThumbs();
    autosize();
    hidePop();
    S.gotResult = false;
    if (!S.busy) busySince = Date.now();
    setBusy(true);
    scroll(true);
  }
  function interrupt() {
    if (!S.busy) return;
    S.interrupted = true;
    control({ subtype: 'interrupt' }).catch(() => {});
  }

  // ---------- input box: autosize, @/ suggestions, images ----------
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(220, input.scrollHeight) + 'px'; }
  function insertAtCursor(s) {
    const a = input.selectionStart, b = input.selectionEnd;
    input.value = input.value.slice(0, a) + s + input.value.slice(b);
    input.setSelectionRange(a + s.length, a + s.length);
    input.focus();
    autosize();
  }
  let popItems = [], popSel = 0, popKind = '';
  function hidePop() { pop.style.display = 'none'; popItems = []; }
  function showPop(kind, items) {
    popKind = kind;
    popItems = items.slice(0, 12);
    popSel = 0;
    if (!popItems.length) { hidePop(); return; }
    pop.innerHTML = '';
    popItems.forEach((it, i) => pop.append(h('div', { class: 'cc-pi' + (i === 0 ? ' on' : ''), onmousedown: (e) => { e.preventDefault(); popSel = i; choosePop(); } },
      h('span', { class: 'cc-pi-ico', html: it.icon || '' }), h('span', { class: 'cc-pi-l' }, it.label), it.desc ? h('span', { class: 'cc-pi-d' }, it.desc) : null)));
    pop.style.display = '';
  }
  function movePop(d) {
    popSel = (popSel + d + popItems.length) % popItems.length;
    [...pop.children].forEach((x, i) => x.classList.toggle('on', i === popSel));
    pop.children[popSel]?.scrollIntoView({ block: 'nearest' });
  }
  function choosePop() {
    const it = popItems[popSel];
    if (!it) return;
    const pos = input.selectionStart;
    const before = input.value.slice(0, pos);
    const m = popKind === 'file' ? before.match(/@([^\s@]*)$/) : before.match(/^\/(\S*)$/);
    const start = pos - (m ? m[0].length : 0);
    const ins = popKind === 'file' ? '@' + it.value + ' ' : '/' + it.value + ' ';
    input.value = input.value.slice(0, start) + ins + input.value.slice(pos);
    input.setSelectionRange(start + ins.length, start + ins.length);
    hidePop();
    autosize();
  }
  async function suggest() {
    const pos = input.selectionStart;
    const before = input.value.slice(0, pos);
    const fm = before.match(/(?:^|\s)@([^\s@]*)$/);
    const cm = before.match(/^\/(\S*)$/);
    if (fm) {
      const q = fm[1].toLowerCase();
      let files = [];
      try { files = await ctx.files(); } catch {}
      const scored = files.map((f) => {
        const lf = f.toLowerCase(), base = lf.split('/').pop();
        const s = !q ? 1 : base.startsWith(q) ? 3 : base.includes(q) ? 2 : lf.includes(q) ? 1 : 0;
        return [s, f];
      }).filter((x) => x[0]).sort((a, b) => b[0] - a[0] || a[1].length - b[1].length).slice(0, 12);
      showPop('file', scored.map(([, f]) => ({ value: f, label: f.split('/').pop(), desc: f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '', icon: ci('file') })));
    } else if (cm) {
      const q = cm[1].toLowerCase();
      const cmds = (S.commands.length ? S.commands : [{ name: 'compact', description: 'Summarize the conversation to free up context' }, { name: 'clear', description: 'Start a new conversation' }, { name: 'review', description: 'Review code changes' }])
        .filter((c) => c.name.toLowerCase().includes(q));
      showPop('cmd', cmds.map((c) => ({ value: c.name, label: '/' + c.name, desc: (c.argumentHint ? c.argumentHint + ' · ' : '') + (c.description || ''), icon: ci('symbol-namespace') })));
    } else hidePop();
  }
  input.addEventListener('input', () => { autosize(); suggest(); });
  input.addEventListener('keydown', (e) => {
    if (pop.style.display !== 'none' && popItems.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); movePop(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); movePop(-1); return; }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) { e.preventDefault(); choosePop(); return; }
      if (e.key === 'Escape') { e.preventDefault(); hidePop(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); return; }
    if (e.key === 'Escape' && S.busy) { e.preventDefault(); interrupt(); return; }
    if (e.key === 'Tab' && e.shiftKey) { e.preventDefault(); const i = MODES.findIndex((m) => m.id === S.mode); setMode(MODES[(i + 1) % (MODES.length - 1)].id); }
  });
  input.addEventListener('blur', () => setTimeout(hidePop, 150));
  el.addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.busy && e.target !== input) { e.preventDefault(); interrupt(); } });
  function renderThumbs() {
    thumbs.innerHTML = '';
    S.images.forEach((im, i) => thumbs.append(h('div', { class: 'cc-thumb' }, h('img', { src: `data:${im.media_type};base64,${im.data}` }),
      h('button', { class: 'cc-thumb-x', title: 'Remove', html: icons.close, onclick: () => { S.images.splice(i, 1); renderThumbs(); } }))));
    thumbs.style.display = S.images.length ? '' : 'none';
  }
  const addImageFile = (file) => {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return;
    if (file.size > 5 * 1024 * 1024) { toast('Image is too large (max 5 MB)', 'error'); return; }
    const rd = new FileReader();
    rd.onload = () => { const [, data] = String(rd.result).split(','); S.images.push({ media_type: file.type, data }); renderThumbs(); };
    rd.readAsDataURL(file);
  };
  input.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (files.length) { e.preventDefault(); files.forEach(addImageFile); }
  });
  el.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files') || [...(e.dataTransfer?.types || [])].includes('text/claudia-path')) { e.preventDefault(); el.classList.add('drop'); } });
  el.addEventListener('dragleave', (e) => { if (e.target === el) el.classList.remove('drop'); });
  el.addEventListener('drop', (e) => {
    el.classList.remove('drop');
    const p = e.dataTransfer?.getData('text/claudia-path');
    if (p) { e.preventDefault(); const rel = ctx.cwd && p.startsWith(ctx.cwd + '/') ? p.slice(ctx.cwd.length + 1) : p; insertAtCursor((input.value && !/\s$/.test(input.value) ? ' ' : '') + '@' + rel + ' '); return; }
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) { e.preventDefault(); files.forEach(addImageFile); }
  });
  renderThumbs();
  renderMode();
  renderModel();

  // ---------- history (resume) ----------
  async function loadHistory() {
    if (!ctx.resume || !ctx.transcript) return;
    let r;
    try { r = await ctx.transcript(ctx.resume); } catch (e) { log.append(h('div', { class: 'cc-note' }, 'Could not load the earlier messages: ' + e.message)); return; }
    const msgs = (r.messages || []).map((x) => (typeof x === 'string' ? JSON.parse(x) : x));
    if (!msgs.length) return;
    empty.remove();
    log.append(h('div', { class: 'cc-divider' }, `Earlier in this conversation`));
    for (const m of msgs) {
      const msg = m.message || {};
      if (m.type === 'user') {
        const c = msg.content;
        if (typeof c === 'string') { if (!/^<(command|local-command|system)/.test(c)) addUserBubble(c, [], true); }
        else if (Array.isArray(c)) {
          const txt = c.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
          const imgs = c.filter((b) => b.type === 'image' && b.source && b.source.data).map((b) => ({ media_type: b.source.media_type, data: b.source.data }));
          if ((txt && !/^<(command|local-command|system)/.test(txt)) || imgs.length) addUserBubble(txt, imgs, true);
          onUser({ message: msg });
        }
      } else if (m.type === 'assistant') {
        onAssistant({ message: msg });
      }
    }
    for (const c of S.tools.values()) if (!c.done) { c.done = true; c.dot.className = 'cc-dot ok'; }
    log.append(h('div', { class: 'cc-divider now' }, 'Now'));
    S.title = '';
    scroll(true);
  }

  loadHistory().finally(() => connect());
  return {
    el,
    focus: () => input.focus(),
    reconnect: () => { if (S.ended || !S.ws) restart(); },
    dispose: () => { const ws = S.ws; S.ws = null; try { ws && ws.close(); } catch {} clearInterval(tick); },
    get sessionId() { return S.sid; },
    get busy() { return S.busy; },
    send: (t) => { input.value = t; submit(); },
  };
}
