// Per-host settings (stored locally) + the Claude launch command builder.
import { h, store, modal } from './ui.js';

export const defaults = {
  claudeMode: 'new', // 'off' | 'new' | 'continue' | 'resume'
  resumeSession: null, // {id, cwd, title} when claudeMode === 'resume'
  remoteControl: false,
  claudeUI: 'chat', // 'chat' (graphical panel) | 'terminal' (Claude Code CLI)
  chatMode: 'default', // permission mode for the chat panel
  claudeCmd: 'claude',
  claudeArgs: '',
  forwards: [], // [{localPort, remoteHost, remotePort}]
};

export function hostKey(req) {
  return String(req.host || '').trim().toLowerCase() + (req.port ? ':' + req.port : '');
}

export function getHostSettings(key) {
  return { ...defaults, claudeUI: store.get('defaultClaudeUI', 'chat'), ...(store.get('host:' + key, {}) || {}) };
}

export function setHostSettings(key, patch) {
  const cur = getHostSettings(key);
  store.set('host:' + key, { ...cur, ...patch });
}

function shq(s) { return /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, `'"'"'`) + "'"; }

/** the plain command for the chat panel (no terminal-only flags) */
export function claudeBase(settings) {
  return [settings.claudeCmd || 'claude', settings.claudeArgs ? settings.claudeArgs.trim() : ''].filter(Boolean).join(' ');
}

/** mode: 'new' | 'continue' | {resume: id} */
export function claudeCommand(settings, mode) {
  const base = [settings.claudeCmd || 'claude'];
  if (settings.claudeArgs) base.push(settings.claudeArgs.trim());
  if (settings.remoteControl) base.push('--remote-control');
  if (mode && mode.resume) return [...base, '--resume', shq(mode.resume)].join(' ');
  if (mode === 'continue') {
    const b = base.join(' ');
    return `${b} --continue || ${b}`;
  }
  return base.join(' ');
}

export async function editHostSettings(key, title) {
  const s = getHostSettings(key);
  // recent conversations seen on this server last time (cached when connected)
  const cached = store.get('sessions:' + key, []) || [];
  if (s.resumeSession && !cached.some((c) => c.id === s.resumeSession.id)) cached.unshift(s.resumeSession);
  // keep each entry short enough to fit the dropdown's width
  const label = (c) => {
    const t = (c.title || c.firstPrompt || c.id).replace(/\s+/g, ' ');
    const dir = c.cwd.split('/').filter(Boolean).pop() || '/';
    const max = 34 - Math.min(dir.length, 12);
    return (t.length > max ? t.slice(0, max - 1) + '…' : t) + '  ·  ' + (dir.length > 12 ? dir.slice(0, 11) + '…' : dir);
  };
  const mode = h('select', { class: 'input select' },
    h('optgroup', { label: 'Basic' },
      h('option', { value: 'off' }, 'Plain shell (no Claude)'),
      h('option', { value: 'new' }, 'New Claude conversation'),
      h('option', { value: 'continue' }, 'Continue last conversation here')),
    cached.length ? h('optgroup', { label: 'Resume this conversation' }, cached.map((c) => h('option', { value: 'resume:' + c.id }, label(c)))) : null);
  mode.value = s.claudeMode === 'resume' && s.resumeSession ? 'resume:' + s.resumeSession.id : s.claudeMode;
  const hint = cached.length ? null : h('div', { class: 'muted', style: { fontSize: '12px' } }, 'Connect once and this server\'s conversations will be listed here, so you can pick one in advance.');
  const rc = h('input', { type: 'checkbox' });
  rc.checked = !!s.remoteControl;
  const ui = h('select', { class: 'input select' },
    h('option', { value: 'chat' }, 'Chat panel (like the VS Code extension)'),
    h('option', { value: 'terminal' }, 'Terminal (Claude Code CLI)'));
  ui.value = s.claudeUI || 'chat';
  const cmd = h('input', { class: 'input mono', value: s.claudeCmd, placeholder: 'claude', spellcheck: 'false' });
  const args = h('input', { class: 'input mono', value: s.claudeArgs, placeholder: 'e.g. --model opus', spellcheck: 'false' });
  const form = h('div', { class: 'settings' },
    h('div', { class: 'field' }, h('label', {}, 'Claude interface'), ui),
    h('div', { class: 'field' }, h('label', {}, 'When you connect'), mode, hint),
    h('label', { class: 'check' }, rc, h('span', {}, h('b', {}, 'Turn on Remote Control'), h('br'), h('span', { class: 'muted' }, 'Terminal interface only: runs with --remote-control so you can continue from the Claude app on your phone or claude.ai'))),
    h('div', { class: 'field' }, h('label', {}, 'Claude command'), cmd),
    h('div', { class: 'field' }, h('label', {}, 'Extra arguments (optional)'), args),
  );
  const r = await modal({ title: `${title} settings`, html: form, buttons: [{ label: 'Cancel', value: false }, { label: 'Save', value: true, kind: 'primary' }], cancelValue: false });
  if (!r) return null;
  const picked = mode.value.startsWith('resume:') ? cached.find((c) => 'resume:' + c.id === mode.value) : null;
  const patch = { claudeMode: picked ? 'resume' : mode.value, resumeSession: picked ? { id: picked.id, cwd: picked.cwd, title: picked.title || picked.firstPrompt } : null, remoteControl: rc.checked, claudeUI: ui.value, claudeCmd: cmd.value.trim() || 'claude', claudeArgs: args.value.trim() };
  setHostSettings(key, patch);
  return getHostSettings(key);
}
