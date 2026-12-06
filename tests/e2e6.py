import json, subprocess, sys, time
from playwright.sync_api import sync_playwright

URL = open('/tmp/app.out').read().split()[0]
results = []


def check(name, cond, info=''):
    results.append((name, bool(cond), info))
    print(('PASS ' if cond else 'FAIL ') + name + (' — ' + str(info) if info else ''), flush=True)


def dev(cmd):
    return subprocess.run(['sudo', '-u', 'dev', 'bash', '-c', cmd], capture_output=True, text=True).stdout


def readf(p):
    try:
        return open(p).read()
    except Exception:
        return ''


for f in ['/tmp/fake-chat-args.txt', '/tmp/fake-chat-mode.txt', '/tmp/fake-chat-model.txt', '/tmp/fake-chat-last-response.json']:
    subprocess.run(['rm', '-f', f])

HOST = json.dumps({'claudeCmd': '/opt/fakebin/fake-claude-chat', 'claudeMode': 'off'})

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    page = b.new_page(viewport={'width': 1440, 'height': 900})
    page.add_init_script(f"if (!localStorage.getItem('skyfold:host:testbox')) localStorage.setItem('skyfold:host:testbox', {json.dumps(HOST)})")
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(URL)
    page.wait_for_selector('.hrow')
    page.locator('.hrow', has_text='testbox').click()
    page.get_by_role('button', name='Trust & Connect').click()
    page.wait_for_selector('.ws', timeout=15000)
    # open ~/project
    page.locator('.tb-folder').click()
    page.locator('.folder-pick .pal-item', has_text='project').first.click()
    page.wait_for_selector('.folder-pick .pal-item:has-text("src")')
    page.locator('.folder-pick .pick-head .btn').click()
    page.wait_for_timeout(500)

    # --- new chat ---
    page.locator('.claude-btn').click()
    page.wait_for_selector('.term.chat .cc')
    check('chat panel opens (default interface)', page.locator('.term.chat .cc-empty').is_visible())
    check('mode shows "Ask before edits"', 'Ask before edits' in page.locator('.cc-mode').inner_text())
    page.wait_for_function("() => document.querySelector('.cc-model') && document.querySelector('.cc-model').textContent.includes('Default (Sonnet)')", timeout=8000)
    check('models from initialize', True)
    args = readf('/tmp/fake-chat-args.txt')
    check('runs claude in stream-json mode with stdio prompts', all(x in args for x in ['-p', '--input-format stream-json', '--output-format stream-json', '--permission-prompt-tool stdio', '--permission-mode default']), args)

    inp = page.locator('.cc-input')
    inp.fill('hello there')
    inp.press('Enter')
    page.wait_for_selector('.cc-meta', timeout=8000)
    check('user bubble shown', page.locator('.cc-user').first.inner_text().strip() == 'hello there')
    t = page.locator('.cc-text').last
    check('assistant markdown rendered', t.locator('strong').count() == 1 and t.locator('pre code').count() == 1 and t.locator('li').count() == 2, t.inner_html()[:200])
    check('result footer with time and cost', '$0.012' in page.locator('.cc-meta').last.inner_text(), page.locator('.cc-meta').last.inner_text())
    check('tab title follows the first prompt', 'hello there' in page.locator('.ttab.on').inner_text())
    check('not busy after result', page.locator('.cc.busy').count() == 0)

    # model switch
    page.locator('.cc-model').click()
    page.locator('.ctx-item', has_text='Opus').click()
    page.wait_for_timeout(500)
    check('model switched via set_model', readf('/tmp/fake-chat-model.txt') == 'opus')

    # --- edit with permission: allow ---
    inp.fill('please edit the readme')
    inp.press('Enter')
    page.wait_for_selector('.cc-ask', timeout=8000)
    ask = page.locator('.cc-ask')
    check('permission card asks about the edit', 'Allow Claude to make this edit to README.md?' in ask.inner_text(), ask.inner_text()[:80])
    check('card shows the diff', ask.locator('.cc-dl.add', has_text='# Demo App').count() == 1 and ask.locator('.cc-dl.del', has_text='# Demo').count() == 1)
    check('status says waiting', 'Waiting for you' in page.locator('.cc-status').inner_text())
    page.screenshot(path='/tmp/shots/100-chat-ask.png')
    ask.locator('.cc-opt', has_text='Yes').first.click()
    page.wait_for_selector('.cc-meta >> nth=1', timeout=8000)
    check('file edited after Yes', '# Demo App' in dev('cat ~/project/README.md'))
    edit = page.locator('.cc-tool.t-Edit').last
    check('edit card: green dot, +1 -1, diff', 'ok' in edit.locator('.cc-dot').get_attribute('class') and '+1' in edit.inner_text() and edit.locator('.cc-dl.add').count() >= 1)
    resp = json.loads(readf('/tmp/fake-chat-last-response.json') or '{}')
    check('allow response carries updatedInput', resp.get('response', {}).get('response', {}).get('behavior') == 'allow' and 'updatedInput' in resp['response']['response'])

    # --- deny with feedback ---
    dev("cd ~/project && git checkout -q README.md")
    inp.fill('edit it again')
    inp.press('Enter')
    page.wait_for_selector('.cc-ask', timeout=8000)
    page.locator('.cc-ask .cc-why').fill('use a different title')
    page.locator('.cc-ask .cc-why').press('Enter')
    page.wait_for_selector('.cc-meta >> nth=2', timeout=8000)
    check('file unchanged after No', '# Demo App' not in dev('cat ~/project/README.md'))
    check('denied card struck through', page.locator('.cc-tool.denied').count() == 1)
    check('feedback sent to Claude', 'use a different title' in page.locator('.cc-text').last.inner_text())

    # --- mode: edit automatically ---
    page.locator('.cc-mode').click()
    page.locator('.ctx-item', has_text='Edit automatically').click()
    page.wait_for_timeout(400)
    check('mode switched via set_permission_mode', readf('/tmp/fake-chat-mode.txt') == 'acceptEdits')
    check('mode label updated', 'Edit automatically' in page.locator('.cc-mode').inner_text())
    inp.fill('edit now')
    inp.press('Enter')
    page.wait_for_selector('.cc-meta >> nth=3', timeout=8000)
    check('auto edit without asking', '# Demo App' in dev('cat ~/project/README.md') and page.locator('.cc-ask').count() == 0)
    dev("cd ~/project && git checkout -q README.md")

    # --- question ---
    inp.fill('ask me something')
    inp.press('Enter')
    page.wait_for_selector('.cc-ask.cc-q', timeout=8000)
    check('question card with options', page.locator('.cc-qopt').count() == 2 and 'Which color theme?' in page.locator('.cc-ask').inner_text())
    page.locator('.cc-qopt', has_text='Blue').click()
    page.wait_for_selector('.cc-text:has-text("You chose: Blue")', timeout=8000)
    check('answer delivered', True)

    # --- plan ---
    inp.fill('make a plan')
    inp.press('Enter')
    page.wait_for_selector('.cc-ask .cc-plan', timeout=8000)
    check('plan card renders markdown', page.locator('.cc-ask .cc-plan strong', has_text='Refactor').count() == 1)
    page.locator('.cc-ask .cc-opt', has_text='Yes, and ask before edits').click()
    page.wait_for_selector('.cc-text:has-text("Plan approved")', timeout=8000)
    check('plan approved, mode back to ask', 'Ask before edits' in page.locator('.cc-mode').inner_text() and readf('/tmp/fake-chat-mode.txt') == 'default')

    # --- todos ---
    inp.fill('update todo list')
    inp.press('Enter')
    page.wait_for_selector('.cc-todo', timeout=8000)
    check('todo list rendered', page.locator('.cc-todo').count() == 3 and page.locator('.cc-todo.in_progress', has_text='Adding tests').count() == 1)

    # --- interrupt ---
    inp.fill('slow please')
    inp.press('Enter')
    page.wait_for_selector('.cc.busy', timeout=5000)
    page.wait_for_timeout(600)
    check('busy status shows Working', 'Working' in page.locator('.cc-status').inner_text())
    inp.press('Escape')
    page.wait_for_function("() => !document.querySelector('.cc.busy')", timeout=8000)
    check('Esc interrupts', page.locator('.cc-note', has_text='Interrupted').count() == 1)

    # --- @ mention and / commands ---
    inp.fill('')
    inp.type('look at @READ')
    page.wait_for_selector('.cc-pop .cc-pi', timeout=5000)
    check('@ suggests files', 'README.md' in page.locator('.cc-pop').inner_text())
    inp.press('Enter')
    check('@ inserts the path', inp.input_value() == 'look at @README.md ', inp.input_value())
    inp.fill('')
    inp.type('/co')
    page.wait_for_selector('.cc-pop .cc-pi', timeout=5000)
    check('/ lists commands from Claude', '/compact' in page.locator('.cc-pop').inner_text())
    inp.press('Escape')
    inp.fill('')

    # --- image paste ---
    page.evaluate("""() => {
      const c = document.createElement('canvas'); c.width = c.height = 8;
      const data = c.toDataURL('image/png').split(',')[1];
      const bin = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
      const f = new File([bin], 'shot.png', { type: 'image/png' });
      const dt = new DataTransfer(); dt.items.add(f);
      document.querySelector('.cc-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    page.wait_for_selector('.cc-thumb img', timeout=3000)
    inp.fill('what is in this image')
    inp.press('Enter')
    page.wait_for_selector('.cc-text:has-text("1 image")', timeout=8000)
    check('pasted image sent to Claude', page.locator('.cc-user .cc-uimgs img').count() == 1)
    page.screenshot(path='/tmp/shots/101-chat.png')

    # --- drag a file from the explorer into the chat ---
    page.locator('.vt[title="Explorer"]').click()
    page.evaluate("""() => {
      const row = [...document.querySelectorAll('.tree .row')].find(r => r.textContent.includes('README.md'));
      const dt = new DataTransfer();
      row.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
      const cc = document.querySelector('.term.chat.on .cc') || document.querySelector('.cc');
      cc.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      cc.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    }""")
    check('dropping a file adds an @mention', '@README.md' in inp.input_value(), inp.input_value())
    inp.fill('')

    # --- split from the chat pane -> another chat ---
    pane = page.locator('.term.chat').first
    pane.hover()
    pane.locator('.pane-b[title="Split right"]').click()
    page.wait_for_selector('.tgroup.on .term.chat >> nth=1', timeout=5000)
    check('split from chat opens a second chat', page.locator('.tgroup.on .term.chat').count() == 2)
    page.locator('.tgroup.on .term.chat').nth(1).locator('.pane-x').click(force=True)
    page.wait_for_timeout(300)

    # --- resume from the conversation list (history shown) ---
    if not page.locator('.convo-pane .slist').first.is_visible():
        page.locator('.panel-head .icon-btn[title="Conversations"]').click()
    page.wait_for_selector('.slist .sitem:has-text("hello there")', timeout=8000)
    page.locator('.slist .sitem', has_text='hello there').first.click()
    page.wait_for_selector('.term.chat.on .cc-divider:has-text("Earlier")', timeout=8000)
    on = page.locator('.term.chat.on')
    check('resumed chat shows earlier messages', on.locator('.cc-user.old', has_text='hello there').count() == 1 and on.locator('.cc-tool.t-Edit').count() >= 1)
    page.wait_for_timeout(800)
    check('resumed with --resume', '--resume' in readf('/tmp/fake-chat-args.txt'))
    on.locator('.cc-input').fill('continue')
    on.locator('.cc-input').press('Enter')
    page.wait_for_selector('.term.chat.on .cc-text:has-text("Echo: continue")', timeout=8000)
    check('resumed chat continues', True)

    # --- session ends -> restart ---
    subprocess.run(['pkill', '-f', 'fake-claude-chat'])
    page.wait_for_selector('.term.chat.on .cc-status:has-text("Session ended")', timeout=8000)
    page.locator('.term.chat.on .cc-link', has_text='Restart').click()
    page.wait_for_timeout(800)
    page.locator('.term.chat.on .cc-input').fill('back again')
    page.locator('.term.chat.on .cc-input').press('Enter')
    page.wait_for_selector('.term.chat.on .cc-text:has-text("Echo: back again")', timeout=8000)
    check('restart after the session ended', True)

    # --- claude missing -> clear error ---
    page.evaluate("""() => { const k = 'skyfold:host:testbox'; const v = JSON.parse(localStorage.getItem(k)); v.claudeCmd = '/nope/claude'; localStorage.setItem(k, JSON.stringify(v)); }""")
    page.locator('.claude-btn').click()
    page.wait_for_selector('.term.chat.on .cc-err', timeout=8000)
    check('missing claude explained', 'not found' in page.locator('.term.chat.on .cc-err').inner_text(), page.locator('.term.chat.on .cc-err').inner_text()[:120])

    # --- settings offer the interface choice ---
    check('no JS errors', not errors, errors)
    b.close()

fails = [r for r in results if not r[1]]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)
