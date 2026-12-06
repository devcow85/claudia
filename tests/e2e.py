import re, subprocess, sys, time
from playwright.sync_api import sync_playwright, expect

URL = open('/tmp/app.out').read().split()[0]
SHOTS = '/tmp/shots'
subprocess.run(['mkdir', '-p', SHOTS])
results = []

def check(name, cond, info=''):
    results.append((name, bool(cond), info))
    print(('PASS ' if cond else 'FAIL ') + name + (' — ' + str(info) if info else ''), flush=True)

def server_cat(path):
    return subprocess.run(['sudo', 'cat', path], capture_output=True, text=True).stdout

def term_text(page):
    return page.evaluate("() => [...document.querySelectorAll('.term.on .xterm-rows > div')].map(d => d.textContent).join('\\n')")

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    page = b.new_page(viewport={'width': 1400, 'height': 880})
    page.add_init_script("try { localStorage.setItem('skyfold:defaultClaudeUI', JSON.stringify('terminal')) } catch (e) {}")
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(URL)
    page.wait_for_selector('.hrow')
    names = page.locator('.hrow .hname').all_inner_texts()
    check('config hosts listed', 'testbox' in names and 'pwbox' in names, names)
    page.screenshot(path=f'{SHOTS}/01-connect.png')

    # --- unknown host prompt then connect ---
    page.locator('.hrow', has_text='testbox').click()
    page.wait_for_selector('.modal .fp', timeout=15000)
    check('unknown host fingerprint shown', 'SHA256:' in page.locator('.modal .fp').inner_text())
    page.screenshot(path=f'{SHOTS}/02-hostkey.png')
    page.get_by_role('button', name='Trust & Connect').click()
    page.wait_for_selector('.ws', timeout=15000)
    kh = open('/tmp/localhome/.ssh/known_hosts').read()
    check('known_hosts written', '[127.0.0.1]:2222 ssh-ed25519' in kh, kh[:60])
    page.wait_for_selector('.row:has-text("project")')
    check('tree shows home dir', '~' in page.locator('.tb-folder').inner_text())

    # --- terminal ---
    page.wait_for_selector('.term.on .xterm-rows')
    time.sleep(1.5)
    page.locator('.term.on .xterm').click()
    page.keyboard.type('echo hi-$((40+2)) && pwd\n')
    time.sleep(1.2)
    t = term_text(page)
    check('terminal runs commands', 'hi-42' in t and '/home/dev' in t, t[-120:].replace('\n', ' | '))
    page.keyboard.type('printf "\\xec\\x95\\x88\\xeb\\x85\\x95\\n"\n')
    time.sleep(0.8)
    check('terminal shows UTF-8 (Korean)', '안녕' in term_text(page))

    # --- tree + open file ---
    page.locator('.row:has-text("project")').first.click()
    page.wait_for_selector('.row:has-text("src")')
    page.locator('.row:has-text("src")').first.click()
    page.wait_for_selector('.row:has-text("main.py")')
    page.locator('.row', has_text=re.compile(r'^main\.py$')).first.click()
    page.wait_for_selector('.tab.on:has-text("main.py")')
    page.wait_for_selector('.cm-content')
    time.sleep(0.5)
    content = page.locator('.cm-content').inner_text()
    check('file opens in editor', 'def hello' in content and '안녕' in content)
    check('python highlighting loaded', page.locator('.cm-content span').count() > 3)
    check('title shows host and folder', 'dev@testbox' in page.title() and '/home/dev' in page.title(), page.title())
    page.screenshot(path=f'{SHOTS}/03-editor.png')

    # --- edit + save ---
    page.locator('.cm-content').click()
    page.keyboard.press('Control+End')
    page.keyboard.type('\n# edited by test 한글\n')
    time.sleep(0.3)
    check('dirty marker on tab', page.locator('.tab.on.dirty').count() == 1)
    page.keyboard.press('Control+s')
    time.sleep(1)
    srv = server_cat('/home/dev/project/src/main.py')
    check('save writes to server', '# edited by test 한글' in srv)
    check('dirty cleared after save', page.locator('.tab.on.dirty').count() == 0)
    owner = subprocess.run(['stat', '-c', '%U %a', '/home/dev/project/src/main.py'], capture_output=True, text=True).stdout.strip()
    check('owner/mode preserved', owner.startswith('dev'), owner)
    leftovers = subprocess.run(['sudo', 'bash', '-c', 'ls -a /home/dev/project/src | grep skyfold || true'], capture_output=True, text=True).stdout
    check('no temp files left', leftovers.strip() == '', leftovers)

    # --- conflict detection ---
    time.sleep(1.1)
    subprocess.run(['sudo', '-u', 'dev', 'bash', '-c', 'echo "# changed outside" >> /home/dev/project/src/main.py'])
    page.locator('.cm-content').click()
    page.keyboard.type('x = 1\n')
    page.keyboard.press('Control+s')
    page.wait_for_selector('.modal:has-text("File changed")', timeout=5000)
    page.screenshot(path=f'{SHOTS}/04-conflict.png')
    check('conflict detected', True)
    page.get_by_role('button', name='Overwrite').click()
    time.sleep(1)
    srv = server_cat('/home/dev/project/src/main.py')
    check('overwrite after conflict', 'x = 1' in srv and 'changed outside' not in srv)

    # --- quick open ---
    page.keyboard.press('Control+p')
    page.wait_for_selector('.palette input')
    page.keyboard.type('appjs')
    page.wait_for_selector('.pal-item.on')
    first = page.locator('.pal-item.on').inner_text()
    check('quick open fuzzy match', 'app.js' in first, first)
    page.keyboard.press('Enter')
    page.wait_for_selector('.tab.on:has-text("app.js")')
    check('quick open opens file', True)

    # --- search ---
    page.keyboard.press('Control+Shift+f')
    page.wait_for_selector('.search-modal input')
    page.locator('.search-modal input').fill('TODO')
    page.keyboard.press('Enter')
    page.wait_for_selector('.sres .file', timeout=10000)
    files = page.locator('.sres .file').all_inner_texts()
    check('search finds matches', len(files) == 2, files)
    page.screenshot(path=f'{SHOTS}/05-search.png')
    page.locator('.sres .hit').filter(has_text='write docs').click()
    page.wait_for_selector('.tab.on:has-text("README.md")')
    check('search result opens file at line', page.evaluate('window.__ws.cursorLine()') == 3, page.evaluate('window.__ws.cursorLine()'))

    # --- new file via context menu ---
    page.locator('.row:has-text("project")').first.click(button='right')
    page.locator('.ctx-item', has_text='New File').click()
    page.locator('.modal input').fill('notes/todo.txt')
    page.keyboard.press('Enter')
    page.wait_for_selector('.tab.on:has-text("todo.txt")', timeout=5000)
    page.keyboard.type('hello')
    page.keyboard.press('Control+s')
    time.sleep(0.8)
    check('new file + nested folder created', server_cat('/home/dev/project/notes/todo.txt') == 'hello')

    # --- rename ---
    page.locator('.row', has_text=re.compile(r'^todo\.txt$')).first.click(button='right')
    page.locator('.ctx-item', has_text='Rename').click()
    page.locator('.modal input').fill('done.txt')
    page.keyboard.press('Enter')
    page.wait_for_selector('.tab:has-text("done.txt")', timeout=5000)
    check('rename updates server and tab', server_cat('/home/dev/project/notes/done.txt') == 'hello')

    # --- delete folder ---
    page.locator('.row', has_text=re.compile(r'^notes$')).first.click(button='right')
    page.locator('.ctx-item', has_text='Delete').click()
    page.get_by_role('button', name='Delete').click()
    time.sleep(1)
    gone = subprocess.run(['sudo', 'test', '-e', '/home/dev/project/notes']).returncode != 0
    check('delete folder recursively', gone)
    check('deleted file tab closed', page.locator('.tab:has-text("done.txt")').count() == 0)

    # --- binary file ---
    page.locator('.row', has_text=re.compile(r'^blob\.bin$')).first.click()
    page.wait_for_selector('.placeholder:has-text("binary file")')
    check('binary file guarded', True)

    # --- symlink ---
    page.locator('.row', has_text=re.compile(r'^link\.py$')).first.click()
    page.wait_for_selector('.tab.on:has-text("link.py")')
    page.locator('.cm-content').click()
    page.keyboard.press('Control+End')
    page.keyboard.type('# via link\n')
    page.keyboard.press('Control+s')
    time.sleep(0.8)
    is_link = subprocess.run(['sudo', 'test', '-L', '/home/dev/project/link.py']).returncode == 0
    check('saving through symlink keeps link', is_link and '# via link' in server_cat('/home/dev/project/src/main.py'))

    # --- disconnect + reconnect keeps unsaved edits ---
    page.locator('.tab', has_text='app.js').click()
    page.locator('.cm-content').click()
    page.keyboard.type('// unsaved work ')
    subprocess.run(['sudo', 'pkill', '-f', 'sshd: dev'])
    page.wait_for_selector('.banner:has-text("Reconnect")', timeout=30000)
    page.screenshot(path=f'{SHOTS}/06-disconnected.png')
    check('disconnect detected (banner)', True)
    page.get_by_role('button', name='Reconnect').click()
    page.wait_for_selector('.banner', state='hidden', timeout=15000)
    check('reconnect works', True)
    check('unsaved edit survived', 'unsaved work' in page.locator('.cm-content').inner_text())
    page.keyboard.press('Control+s')
    time.sleep(1)
    check('save after reconnect', 'unsaved work' in server_cat('/home/dev/project/src/app.js'))
    time.sleep(1)
    page.locator('.term.on .xterm').click()
    page.keyboard.press('Enter')
    time.sleep(1.5)
    page.keyboard.type('echo again-$((2*3))\n')
    time.sleep(1)
    check('terminal revived after reconnect', 'again-6' in term_text(page), term_text(page).replace(chr(10),' | ')[-600:])

    # --- second terminal starting in a folder ---
    page.locator('.row:has-text("src")').first.click(button='right')
    page.locator('.ctx-item', has_text='Open Terminal Here').click()
    time.sleep(1.5)
    page.keyboard.type('pwd\n')
    time.sleep(0.8)
    check('terminal opens in folder', '/home/dev/project/src' in term_text(page))
    page.screenshot(path=f'{SHOTS}/07-full.png')

    # --- disconnect, then password login ---
    page.locator('.tb-host').click(); page.locator('.ctx-item', has_text='Disconnect').click()
    page.locator('.modal button', has_text='Disconnect').click()
    page.wait_for_selector('.hrow')
    check('recent list updated', 'testbox' in page.locator('.hlist').first.inner_text())
    page.locator('.hrow', has_text='pwbox').last.click()
    page.wait_for_selector('.modal:has-text("Authentication")', timeout=15000)
    page.screenshot(path=f'{SHOTS}/08-password.png')
    page.locator('.modal input[type=password]').fill('wrongpass')
    page.keyboard.press('Enter')
    page.wait_for_selector('.modal:has-text("may be incorrect")', timeout=15000)
    check('wrong password re-prompts', True)
    page.locator('.modal input[type=password]').fill('devpass123')
    page.keyboard.press('Enter')
    page.wait_for_selector('.ws', timeout=15000)
    check('password auth works', True)
    page.locator('.tb-host').click(); page.locator('.ctx-item', has_text='Disconnect').click()
    page.locator('.modal button', has_text='Disconnect').click()
    page.wait_for_selector('.hrow')

    # --- host key mismatch is refused ---
    subprocess.run(['bash', '-c', "ssh-keygen -q -t ed25519 -N '' -f /tmp/otherkey <<< y >/dev/null; echo \"[127.0.0.1]:2222 $(cut -d' ' -f1,2 /tmp/otherkey.pub)\" > /tmp/localhome/.ssh/known_hosts"])
    page.locator('.new-btn').click()
    page.locator('.manual input').first.fill('testbox')
    page.locator('.manual button[type=submit]').click()
    page.wait_for_selector('.err', timeout=15000)
    msg = page.locator('.err').inner_text()
    check('host key mismatch refused', 'does not match' in msg, msg[:80])
    page.screenshot(path=f'{SHOTS}/09-mismatch.png')

    check('no JS errors', not errors, errors)
    b.close()

fails = [r for r in results if not r[1]]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)
