import '@vscode/codicons/dist/codicon.css';
import './style.css';
import { keepLife, reportTitle, reportDrag, appInfo } from './api.js';
import { renderConnect } from './connect.js';
import { openWorkspace } from './workspace.js';

const root = document.getElementById('root');
keepLife();
// running inside the native Mac window? -> page draws the title-bar row
appInfo().then((i) => { if (i.native) document.documentElement.classList.add('native'); });
setInterval(reportDrag, 400);
addEventListener('resize', reportDrag);

// Block the browser's own shortcuts that make no sense inside the app window.
window.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && ['p', 's', 'o', 'g'].includes(k) && !e.shiftKey) e.preventDefault();
});
window.addEventListener('contextmenu', (e) => {
  if (!e.target.closest('.cm-editor, input, textarea, .xterm')) e.preventDefault();
});

function showConnect() {
  reportTitle('');
  renderConnect(root, openWs);
}
function openWs(session) {
  window.__ws = openWorkspace(root, session, showConnect, openWs);
}
showConnect();
