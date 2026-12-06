import sys, time, urllib.request, subprocess
from playwright.sync_api import sync_playwright

URL = open('/tmp/app.out').read().split()[0]
results = []


def check(name, cond, info=''):
    results.append((name, bool(cond), info))
    print(('PASS ' if cond else 'FAIL ') + name + (' — ' + str(info) if info else ''), flush=True)


def fetch(port):
    try:
        return urllib.request.urlopen(f'http://127.0.0.1:{port}/', timeout=3).read().decode().strip()
    except Exception as e:
        return repr(e)


subprocess.run(['sudo','-u','dev','bash','-c','mkdir -p /tmp/www2 && echo PORT5005 > /tmp/www2/index.html && cd /tmp/www2 && (nohup python3 -m http.server 5005 >/dev/null 2>&1 &)'])
time.sleep(1)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    page = b.new_page(viewport={'width': 1440, 'height': 900})
    page.add_init_script("try { localStorage.setItem('skyfold:defaultClaudeUI', JSON.stringify('terminal')) } catch (e) {}")
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(URL)
    page.wait_for_selector('.hrow')
    page.locator('.hrow', has_text='testbox').click()
    page.get_by_role('button', name='Trust & Connect').click()
    page.wait_for_selector('.ws', timeout=15000)
    page.wait_for_timeout(1000)

    # --- Claude icon: line style in buttons, colour only on the active tab ---
    btn = page.locator('.claude-btn')
    check('Claude button uses the line icon', btn.locator('.cl-line').is_visible() and not btn.locator('img.cl-mark').is_visible())
    col = btn.evaluate("e => getComputedStyle(e.querySelector('.cl-line')).backgroundColor")
    other = page.locator('.panel-head .icon-btn[title="New terminal"]').evaluate("e => getComputedStyle(e).color")
    check('line icon has the same colour as other buttons', col == other, (col, other))
    check('active Claude tab keeps the orange icon', page.locator('.ttab.on img.cl-mark').is_visible())
    page.locator('.panel-head .icon-btn[title="New terminal"]').click()
    page.wait_for_timeout(500)
    check('inactive Claude tab shows the line icon', page.locator('.ttab:not(.on) .cl-line').first.is_visible())
    page.locator('.panel-head').screenshot(path='/tmp/shots/90-head.png')

    # --- ports view ---
    page.locator('.ports-tab').click()
    page.wait_for_selector('.pt-row:has-text("localhost:8090")')
    heads = page.locator('.pt-head').inner_text().upper()
    check('VS Code-style columns', all(x in heads for x in ['PORT', 'FORWARDED ADDRESS', 'RUNNING PROCESS', 'ORIGIN']), heads)
    cfg = page.locator('.pt-row', has_text='localhost:8090')
    check('config forward shows origin SSH Config', 'SSH Config' in cfg.inner_text(), cfg.inner_text())
    page.wait_for_selector('.pt-row.detected:has-text("5005")', timeout=8000)
    det = page.locator('.pt-row.detected', has_text='5005')
    check('server port 5005 detected with its process', 'python' in det.inner_text(), det.inner_text())
    pw = page.evaluate("() => { const p = document.querySelector('.ports-pane'); return [p.scrollWidth, p.clientWidth, document.querySelector('.pt-row').getBoundingClientRect().width, p.getBoundingClientRect().width]; }")
    check('table fills the panel width without overflow', pw[0] <= pw[1] + 1 and abs(pw[2] - pw[3]) < 30, pw)
    page.screenshot(path='/tmp/shots/91-ports.png')

    # forward the detected port: 5005 is busy on this machine, so another local port is used
    det.locator('.pt-go').click()
    page.wait_for_selector('.pt-row:not(.detected):has-text("5005")', timeout=8000)
    row = page.locator('.pt-row:not(.detected)', has_text='5005').first
    addr = row.locator('.pt-addr a').inner_text()
    lp = int(addr.split(':')[1])
    check('busy local port -> another port chosen', lp != 5005, addr)
    check('forward to the chosen port works', fetch(lp) == 'PORT5005', fetch(lp))
    check('process shown for the forwarded port', 'python' in row.locator('.pt-proc').inner_text(), row.locator('.pt-proc').inner_text())
    check('no longer listed as detected', page.locator('.pt-row.detected', has_text='5005').count() == 0)

    # label
    row.locator('.pt-port').dblclick()
    page.locator('.modal input').fill('Web app')
    page.locator('.modal button', has_text='OK').click()
    page.wait_for_selector('.pt-row .pt-label:has-text("Web app")')
    check('port label set', 'Web app' in page.locator('.pt-row:not(.detected)', has_text='5005').first.inner_text())

    # change local port
    row = page.locator('.pt-row:not(.detected)', has_text='Web app').first
    row.hover()
    row.locator('.icon-btn[title="Change local port"]').click()
    page.locator('.modal input').fill('8097')
    page.locator('.modal button', has_text='OK').click()
    page.wait_for_selector('.pt-row:has-text("localhost:8097")', timeout=6000)
    check('local port changed', fetch(8097) == 'PORT5005' and 'PORT5005' not in fetch(lp), (fetch(8097), fetch(lp)))

    # add with the inline row, plain port number
    page.locator('.pt-fwd-btn').click()
    page.locator('.pt-add .input').fill('abc')
    page.locator('.pt-add .input').press('Enter')
    check('invalid input rejected', page.locator('.pt-add .input.bad').count() == 1)
    page.locator('.pt-add .input').fill('localhost:5005')
    page.locator('.pt-add .input').press('Escape')
    check('Esc closes the add row', not page.locator('.pt-add').is_visible())

    # stop
    row = page.locator('.pt-row:not(.detected)', has_text='localhost:8097')
    row.hover()
    row.locator('.icon-btn[title^="Stop forwarding"]').click()
    page.wait_for_timeout(600)
    check('stop forwarding', 'PORT5005' not in fetch(8097) and page.locator('.pt-row.detected', has_text='5005').count() == 1)

    # narrow panel: less important columns hide, no overflow
    page.set_viewport_size({'width': 760, 'height': 800})
    page.wait_for_timeout(500)
    pw = page.evaluate("() => { const p = document.querySelector('.ports-pane'); return [p.scrollWidth, p.clientWidth]; }")
    check('narrow: no horizontal overflow', pw[0] <= pw[1] + 1, pw)
    check('narrow: process/origin columns hidden', not page.locator('.pt-head .pt-proc').is_visible())
    page.screenshot(path='/tmp/shots/92-ports-narrow.png')
    check('no JS errors', not errors, errors)
    b.close()

fails = [r for r in results if not r[1]]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)

subprocess.run(['pkill','-f','http.server 5005'])
