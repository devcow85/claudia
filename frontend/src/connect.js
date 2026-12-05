import { h, modal, store, icons } from './ui.js';

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="100 100 824 824"><defs> <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#26262a"/><stop offset="1" stop-color="#141416"/></linearGradient> <linearGradient id="g1" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffb08a"/><stop offset="1" stop-color="#e2774f"/></linearGradient> <linearGradient id="g2" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f08e66"/><stop offset="1" stop-color="#b9532f"/></linearGradient></defs><rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)"/><rect x="100" y="100" width="824" height="824" rx="185" fill="none" stroke="rgba(255,255,255,.10)" stroke-width="6"/><polygon points="300,420 400,300 624,300 724,420" fill="url(#g1)"/><polygon points="400,300 470,420 512,300" fill="#ffc6a8"/><polygon points="512,300 554,420 624,300" fill="#ffc6a8" opacity=".75"/><polygon points="300,420 724,420 512,760" fill="url(#g2)"/><polygon points="470,420 554,420 512,760" fill="#f39a74" opacity=".85"/><polygon points="300,420 470,420 512,760" fill="#d86d47" opacity=".55"/><polyline points="300,420 724,420" stroke="#ffd9c4" stroke-width="6" opacity=".6"/></svg>`;
import { api, getHosts, appInfo } from './api.js';
import { hostKey, editHostSettings, getHostSettings } from './settings.js';

// Runs connect with interactive handling of unknown host keys and auth prompts.
// Returns {conn, req}, null on user cancel, or throws ApiError.
export async function connectFlow(req) {
  req = { ...req };
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const conn = await api('connect', req);
      return { conn, req };
    } catch (e) {
      const d = e.data || {};
      if (d.code === 'unknown_host') {
        const ok = await modal({
          title: 'First connection to this server',
          message: `${d.host}\nCheck that the server's fingerprint is correct, then click Trust. It will be saved to ~/.ssh/known_hosts.`,
          html: h('div', { class: 'fp' }, `${d.keyType}\n${d.fingerprint}`),
          buttons: [{ label: 'Cancel', value: false }, { label: 'Trust & Connect', value: true, kind: 'primary' }],
          cancelValue: false,
        });
        if (!ok) return null;
        req.acceptFingerprint = d.fingerprint;
        continue;
      }
      if (d.code === 'auth_failed') {
        const enc = d.encryptedKeys || [];
        const fields = [];
        if (enc.length) fields.push({ name: 'passphrase', label: `Key passphrase (${enc.map((p) => p.split('/').pop()).join(', ')})`, type: 'password' });
        fields.push({ name: 'password', label: d.jump ? `Jump host password (${d.host})` : 'Password', type: 'password' });
        const tried = d.jump ? req.jumpPassword : (req.password || req.passphrase);
        const r = await modal({
          title: d.jump ? 'Jump host authentication required' : 'Authentication required',
          message: d.error + (tried ? '\nThe password or passphrase may be incorrect.' : ''),
          fields,
          buttons: [{ label: 'Cancel', value: null }, { label: 'Connect', value: true, kind: 'primary' }],
        });
        if (!r || r.button !== true) return null;
        if (r.values.passphrase) req.passphrase = r.values.passphrase;
        if (r.values.password) { if (d.jump) req.jumpPassword = r.values.password; else req.password = r.values.password; }
        if (!r.values.passphrase && !r.values.password) return null;
        continue;
      }
      throw e;
    }
  }
  return null;
}

function recentKey(r) { return `${r.user || ''}@${r.host}:${r.port || ''}|${r.jump || ''}`; }

export function addRecent(req, label) {
  const list = store.get('recent', []).filter((x) => recentKey(x) !== recentKey(req));
  list.unshift({ host: req.host, user: req.user || '', port: req.port || 0, jump: req.jump || '', label, keyPath: req.keyPath || '', at: Date.now() });
  store.set('recent', list.slice(0, 15));
}

function ago(ts) {
  if (!ts) return '';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function renderConnect(root, onConnected) {
  root.innerHTML = '';
  const verEl = h('span', { class: 'app-ver' });
  appInfo().then((i) => { if (i.version) verEl.textContent = 'v' + i.version; });
  let busy = false;
  let allHosts = [];
  let localUser = '';
  const errBox = h('div', { class: 'err', style: { display: 'none' } });
  const showErr = (m) => { errBox.textContent = m; errBox.style.display = m ? '' : 'none'; };

  // ---------- new-connection form (collapsed by default) ----------
  const inp = (attrs) => h('input', { autocomplete: 'off', spellcheck: 'false', ...attrs });
  const hostIn = inp({ placeholder: 'ubuntu@192.168.0.10  or an ssh config alias' });
  const userIn = inp({ placeholder: '(optional)' });
  const portIn = inp({ placeholder: '22', inputmode: 'numeric' });
  const passIn = inp({ type: 'password', placeholder: 'Leave empty for key authentication' });
  const jumpIn = inp({ placeholder: 'user@bastion.example.com:22  (comma-separated)' });
  const jumpPassIn = inp({ type: 'password', placeholder: 'If the jump host uses a password' });
  const keyIn = inp({ placeholder: '~/.ssh/id_ed25519 (optional)' });
  const goBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Connect');
  const form = h('form', { class: 'manual', style: { display: 'none' }, onsubmit: (e) => {
    e.preventDefault();
    const host = hostIn.value.trim();
    if (!host) { hostIn.focus(); return; }
    go({ host, user: userIn.value.trim(), port: parseInt(portIn.value, 10) || 0, password: passIn.value,
      jump: jumpIn.value.trim(), jumpPassword: jumpPassIn.value, keyPath: keyIn.value.trim() }, goBtn);
  } },
    h('div', { class: 'field' }, h('label', {}, 'Host'), hostIn),
    h('div', { class: 'field' }, h('label', {}, 'User'), userIn),
    h('div', { class: 'field' }, h('label', {}, 'Port'), portIn),
    h('div', { class: 'field full' }, h('label', {}, 'Password'), passIn),
    h('div', { class: 'field wide' }, h('label', {}, 'Jump host (ProxyJump)'), jumpIn),
    h('div', { class: 'field' , style: { gridColumn: 'span 2' } }, h('label', {}, 'Jump host password'), jumpPassIn),
    h('div', { class: 'field full' }, h('label', {}, 'Private key file'), keyIn),
    h('div', { class: 'actions' }, h('span', { class: 'muted' }, 'Successful connections are added to Recent'), goBtn),
  );
  const newBtn = h('button', { class: 'btn primary new-btn', onclick: () => toggleForm() }, h('span', { html: icons.plus }), 'New Connection');
  function toggleForm(open = form.style.display === 'none') {
    form.style.display = open ? '' : 'none';
    newBtn.classList.toggle('on', open);
    if (open) hostIn.focus(); else filterIn.focus();
  }

  async function go(req, btn) {
    if (busy) return;
    busy = true;
    showErr('');
    const label0 = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Connecting'; }
    root.querySelector('.connect').classList.add('busy');
    try {
      const r = await connectFlow(req);
      if (r) {
        addRecent(r.req, r.conn.label);
        onConnected(r);
        return;
      }
    } catch (e) {
      showErr(e.message);
      errBox.scrollIntoView({ block: 'nearest' });
    } finally {
      busy = false;
      if (btn) { btn.disabled = false; btn.innerHTML = label0; }
      root.querySelector('.connect')?.classList.remove('busy');
    }
  }

  // ---------- lists ----------
  const filterIn = inp({ class: 'input', placeholder: 'Search hosts…  (Enter connects to the first one)' });
  const recentList = h('div', { class: 'hlist' });
  const cfgList = h('div', { class: 'hlist' }, h('div', { class: 'empty-hint' }, 'Loading…'));
  let recentOpen = store.get('recentOpen', true);
  const recentHead = h('button', { class: 'sec-head', onclick: () => { recentOpen = !recentOpen; store.set('recentOpen', recentOpen); render(); } });
  const cfgHead = h('div', { class: 'sec-head static' });

  function row({ name, sub, badges = [], req, removable, sKey }) {
    const btnSet = h('button', { class: 'icon-btn', title: 'Host settings (Claude on connect, …)', html: icons.gear, onclick: async (e) => { e.stopPropagation(); await editHostSettings(sKey, name); render(); } });
    const btnDel = removable && h('button', { class: 'icon-btn', title: 'Remove from Recent', html: icons.close, onclick: (e) => {
      e.stopPropagation();
      store.set('recent', store.get('recent', []).filter((y) => recentKey(y) !== recentKey(req)));
      render();
    } });
    const st = getHostSettings(sKey);
    const claudeBadge = st.claudeMode !== 'off' ? h('span', { class: 'badge claude', title: 'Starts Claude on connect' }, st.remoteControl ? 'Claude · RC' : 'Claude') : null;
    const el = h('div', { class: 'hrow', tabindex: '0', onclick: () => go(req, null), onkeydown: (e) => { if (e.key === 'Enter') go(req, null); } },
      h('span', { class: 'hico', html: icons.server }),
      h('div', { class: 'hmain' }, h('div', { class: 'hname' }, name), h('div', { class: 'hsub' }, sub)),
      h('div', { class: 'hbadges' }, claudeBadge, badges.map((b) => h('span', { class: 'badge' }, b))),
      h('div', { class: 'hact' }, btnSet, btnDel));
    el._req = req;
    return el;
  }

  function matches(q, ...fields) { return !q || fields.some((f) => String(f || '').toLowerCase().includes(q)); }

  function render() {
    const q = filterIn.value.trim().toLowerCase();
    const recent = store.get('recent', []).filter((r) => matches(q, r.host, r.label, r.jump));
    recentHead.innerHTML = '';
    recentHead.append(h('span', { class: 'chev' + (recentOpen || q ? ' open' : '') }, '▶'), 'Recent', h('span', { class: 'cnt' }, recent.length));
    recentList.innerHTML = '';
    recentList.style.display = (recentOpen || q) && recent.length ? '' : 'none';
    recentHead.style.display = recent.length ? '' : 'none';
    for (const r of recent) {
      recentList.append(row({ name: r.host, sub: [r.label, r.jump && `via ${r.jump}`, ago(r.at)].filter(Boolean).join('  ·  '),
        req: { host: r.host, user: r.user, port: r.port, jump: r.jump, keyPath: r.keyPath }, removable: true, sKey: hostKey(r) }));
    }
    const hosts = allHosts.filter((c) => matches(q, c.alias, c.hostname, c.user));
    cfgHead.innerHTML = '';
    cfgHead.append('~/.ssh/config', h('span', { class: 'cnt' }, hosts.length));
    cfgList.innerHTML = '';
    if (!allHosts.length) cfgList.append(h('div', { class: 'empty-hint' }, 'No hosts in ~/.ssh/config. Use + New Connection above.'));
    else if (!hosts.length) cfgList.append(h('div', { class: 'empty-hint' }, 'No matches'));
    for (const c of hosts) {
      const sub = `${c.user || localUser}@${c.hostname}${c.port && c.port !== 22 ? ':' + c.port : ''}`;
      const badges = [];
      if (c.proxyJump) badges.push(`via ${c.proxyJump}`);
      if (c.localForwards?.length) badges.push(`${c.localForwards.length} forward${c.localForwards.length > 1 ? 's' : ''}`);
      cfgList.append(row({ name: c.alias, sub, badges, req: { host: c.alias }, sKey: hostKey({ host: c.alias }) }));
    }
  }

  filterIn.addEventListener('input', render);
  filterIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      const first = root.querySelector('.hrow');
      if (first) go(first._req, null);
      else if (filterIn.value.trim()) { toggleForm(true); hostIn.value = filterIn.value.trim(); }
    } else if (e.key === 'ArrowDown') { e.preventDefault(); root.querySelector('.hrow')?.focus(); }
  });
  root.addEventListener('keydown', (e) => {
    const cur = document.activeElement;
    if (!cur?.classList?.contains('hrow')) return;
    const rows = [...root.querySelectorAll('.hrow')];
    const i = rows.indexOf(cur);
    if (e.key === 'ArrowDown') { e.preventDefault(); rows[i + 1]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); (rows[i - 1] || filterIn).focus(); }
  });

  root.append(h('div', { class: 'connect' }, h('div', { class: 'connect-inner' },
    h('div', { class: 'brand' },
      h('div', { class: 'logo', html: LOGO }),
      h('div', { style: { flex: 1 } }, h('h1', { class: 'app-name' }, 'Claudia', verEl), h('p', {}, 'Work with Claude Code on your SSH servers')),
      newBtn),
    form,
    errBox,
    h('div', { class: 'filter' }, filterIn),
    recentHead, recentList,
    cfgHead, cfgList,
  )));
  render();
  filterIn.focus();

  getHosts().then((r) => { allHosts = r.hosts; localUser = r.localUser; render(); });
}
