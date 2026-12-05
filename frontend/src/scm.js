// Source Control (git) view for the left panel.
import { h, icons, fileIcon, basename, dirname, contextMenu, confirmBox, toast } from './ui.js';

const statusName = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', U: 'Conflict', '?': 'Untracked', T: 'Type changed' };

/**
 * ctx: { call(op, body), root(), openFile(path), openDiff({top, rel, mode, status}), flash(msg), onCount(n) }
 */
export function createScm(ctx) {
  let st = null; // last git_status result
  let busy = false;
  let timer = null;

  const branchBtn = h('button', { class: 'scm-branch', title: 'Switch branch', onclick: (e) => branchMenu(e) });
  const actions = h('div', { class: 'scm-actions' },
    h('button', { class: 'icon-btn', title: 'Pull (fast-forward only)', html: icons.pull, onclick: () => remote('git_pull', 'Pulled') }),
    h('button', { class: 'icon-btn', title: 'Push', html: icons.push, onclick: () => remote('git_push', 'Pushed') }),
    h('button', { class: 'icon-btn', title: 'Fetch', html: icons.fetch, onclick: () => remote('git_fetch', 'Fetched') }),
    h('button', { class: 'icon-btn', title: 'Refresh', html: icons.refresh, onclick: () => refresh() }));
  const msgIn = h('textarea', { class: 'input scm-msg', rows: 2, placeholder: 'Message (⌘Enter to commit)', spellcheck: 'false' });
  const commitBtn = h('button', { class: 'btn primary scm-commit', onclick: () => commit() }, h('span', { html: icons.check }), h('span', { class: 'cl' }, 'Commit'));
  const lists = h('div', { class: 'scm-lists' });
  const note = h('div', { class: 'side-note' });
  const el = h('div', { class: 'scm' },
    h('div', { class: 'scm-top' }, branchBtn, h('span', { class: 'sp' }), actions),
    h('div', { class: 'scm-box' }, msgIn, commitBtn),
    note, lists);
  msgIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit(); }
  });

  const staged = () => (st?.files || []).filter((f) => f.x !== ' ' && f.x !== '?');
  const changes = () => (st?.files || []).filter((f) => f.y !== ' ' || f.x === '?');

  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      st = await ctx.call('git_status', { path: ctx.root() });
    } catch (e) {
      st = null;
      note.textContent = e.message;
    } finally { busy = false; }
    render();
  }

  function refreshSoon() {
    clearTimeout(timer);
    timer = setTimeout(refresh, 400);
  }

  function render() {
    lists.innerHTML = '';
    const repo = st && st.repo;
    el.classList.toggle('no-repo', !repo);
    if (!st) { ctx.onCount(0); return; }
    if (!repo) {
      note.textContent = 'This folder is not inside a Git repository.';
      branchBtn.innerHTML = '';
      ctx.onCount(0);
      return;
    }
    note.textContent = '';
    branchBtn.innerHTML = '';
    branchBtn.append(h('span', { html: icons.branch }), h('span', { class: 'bn' }, st.branch || '?'),
      st.ahead ? h('span', { class: 'ab', title: `${st.ahead} commit(s) to push` }, `↑${st.ahead}`) : '',
      st.behind ? h('span', { class: 'ab', title: `${st.behind} commit(s) to pull` }, `↓${st.behind}`) : '');
    const s = staged(), c = changes();
    ctx.onCount(new Set([...s, ...c].map((f) => f.path)).size);
    commitBtn.querySelector('.cl').textContent = s.length ? `Commit (${s.length})` : 'Commit';
    commitBtn.title = s.length ? 'Commit staged changes' : 'Stage all changes and commit';
    if (!s.length && !c.length) {
      lists.append(h('div', { class: 'side-note' }, 'No changes.' + (st.noCommits ? ' (no commits yet)' : '')));
      return;
    }
    if (s.length) lists.append(section('Staged Changes', s, true));
    if (c.length) lists.append(section('Changes', c, false));
  }

  function section(title, files, isStaged) {
    const body = h('div', {});
    const head = h('div', { class: 'scm-sec' },
      h('span', { class: 'cf-chev', html: icons.chevDown }), h('span', { class: 'cf-sec-t' }, title),
      h('span', { class: 'scm-sec-act' },
        isStaged
          ? h('button', { class: 'icon-btn', title: 'Unstage all', html: icons.minus, onclick: (e) => { e.stopPropagation(); git('git_unstage', files.map((f) => f.path)); } })
          : h('button', { class: 'icon-btn', title: 'Stage all', html: icons.plus, onclick: (e) => { e.stopPropagation(); git('git_stage', files.map((f) => f.path)); } })),
      h('span', { class: 'cnt' }, files.length));
    head.addEventListener('click', () => { const closed = body.style.display === 'none'; body.style.display = closed ? '' : 'none'; head.classList.toggle('closed', !closed); });
    for (const f of files) body.append(fileRow(f, isStaged));
    return h('div', {}, head, body);
  }

  function fileRow(f, isStaged) {
    const code = isStaged ? f.x : (f.x === '?' ? 'U' : f.y);
    const label = f.x === '?' ? 'Untracked' : statusName[code] || code;
    const full = st.top + '/' + f.path;
    const row = h('div', { class: 'scm-file', title: `${f.path}${f.orig ? ' ← ' + f.orig : ''} — ${label}`,
      onclick: () => ctx.openDiff({ top: st.top, rel: f.path, mode: isStaged ? 'staged' : 'work', code, untracked: f.x === '?' }) },
      h('span', { class: 'ico', html: fileIcon(f.path) }),
      h('span', { class: 'sf-name' }, basename(f.path)),
      h('span', { class: 'sf-dir' }, dirname(f.path) === '/' || !f.path.includes('/') ? '' : dirname('/' + f.path).slice(1)),
      h('span', { class: 'sf-act' },
        code !== 'D' ? h('button', { class: 'icon-btn', title: 'Open file', html: icons.goFile, onclick: (e) => { e.stopPropagation(); ctx.openFile(full); } }) : null,
        !isStaged ? h('button', { class: 'icon-btn', title: f.x === '?' ? 'Delete untracked file' : 'Discard changes', html: icons.discard, onclick: (e) => { e.stopPropagation(); discard(f); } }) : null,
        isStaged
          ? h('button', { class: 'icon-btn', title: 'Unstage', html: icons.minus, onclick: (e) => { e.stopPropagation(); git('git_unstage', [f.path]); } })
          : h('button', { class: 'icon-btn', title: 'Stage', html: icons.plus, onclick: (e) => { e.stopPropagation(); git('git_stage', [f.path]); } })),
      h('span', { class: 'sf-code c-' + (code === '?' ? 'U' : code) }, f.x === '?' ? 'U' : code));
    return row;
  }

  async function git(op, paths, extra = {}) {
    try {
      const r = await ctx.call(op, { top: st.top, paths, ...extra });
      await refresh();
      return r;
    } catch (e) { toast(e.message, 'error'); await refresh(); return null; }
  }

  async function discard(f) {
    const untracked = f.x === '?';
    const ok = await confirmBox(untracked ? 'Delete untracked file?' : 'Discard changes?',
      `${f.path}\n\n${untracked ? 'The file will be deleted.' : 'Your changes to this file will be lost.'} This can't be undone.`, untracked ? 'Delete' : 'Discard', true);
    if (!ok) return;
    await git(untracked ? 'git_clean' : 'git_discard', [f.path]);
  }

  async function commit() {
    if (!st?.repo) return;
    const msg = msgIn.value.trim();
    if (!msg) { msgIn.focus(); ctx.flash('Enter a commit message'); return; }
    if (!staged().length) {
      if (!changes().length) { ctx.flash('Nothing to commit'); return; }
      const ok = await confirmBox('Stage all changes and commit?', 'There are no staged changes.', 'Stage All & Commit');
      if (!ok) return;
      if (!(await git('git_stage', changes().map((f) => f.path)))) return;
    }
    commitBtn.disabled = true;
    try {
      await ctx.call('git_commit', { top: st.top, message: msg });
      msgIn.value = '';
      toast('Committed: ' + msg.split('\n')[0], 'ok');
    } catch (e) { toast(e.message, 'error'); }
    finally { commitBtn.disabled = false; refresh(); }
  }

  async function remote(op, done) {
    if (!st?.repo) return;
    ctx.flash(done.replace(/ed$/, 'ing') + '…');
    try {
      const r = await ctx.call(op, { top: st.top });
      toast(done + (r.out ? '\n' + r.out.split('\n').slice(-3).join('\n') : ''), 'ok');
    } catch (e) { toast(e.message, 'error'); }
    ctx.flash('');
    refresh();
  }

  async function branchMenu(e) {
    if (!st?.repo) return;
    const r = e.currentTarget.getBoundingClientRect();
    let branches = [];
    try { branches = (await ctx.call('git_branches', { top: st.top })).branches; } catch (err) { toast(err.message, 'error'); return; }
    contextMenu(r.left, r.bottom + 4, branches.length ? branches.map((b) => ({
      label: (b === st.branch ? '● ' : '   ') + b,
      action: async () => {
        if (b === st.branch) return;
        await git('git_checkout', [], { branch: b });
        ctx.flash('Switched to ' + b);
      },
    })) : [{ label: 'No branches', action: () => {} }]);
  }

  return { el, refresh, refreshSoon, status: () => st };
}
