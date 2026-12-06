import sys
from playwright.sync_api import sync_playwright

URL = open('/tmp/app.out').read().split()[0]
BASE = URL.split('/?')[0]
results = []


def check(name, cond, info=''):
    results.append((name, bool(cond), info))
    print(('PASS ' if cond else 'FAIL ') + name + (' — ' + str(info) if info else ''), flush=True)


with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = b.new_context(viewport={'width': 1440, 'height': 900})
    page = ctx.new_page()
    page.add_init_script("try { localStorage.setItem('skyfold:defaultClaudeUI', JSON.stringify('terminal')) } catch (e) {}")
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(URL)
    page.wait_for_selector('.hrow')
    page.locator('.hrow', has_text='testbox').click()
    page.get_by_role('button', name='Trust & Connect').click()
    page.wait_for_selector('.ws', timeout=15000)
    page.locator('.vt[title="Explorer"]').click()
    page.locator('.tree .row:has-text("project")').first.click()
    page.wait_for_selector('.tree .row:has-text("logo.png")')

    # --- PNG ---
    page.locator('.tree .row:has-text("logo.png")').click()
    page.wait_for_selector('.tab.on:has-text("logo.png")')
    page.wait_for_function("() => { const i = document.querySelector('.preview.image img'); return i && i.complete && i.naturalWidth > 0; }", timeout=8000)
    nw = page.evaluate("() => document.querySelector('.preview.image img').naturalWidth")
    check('PNG shown as image', nw == 320, nw)
    check('size and dimensions shown', '320 × 200' in page.locator('.preview.image .pv-info').inner_text(), page.locator('.preview.image .pv-info').inner_text())
    check('editor hidden behind the preview', page.locator('.preview.image').is_visible())
    page.locator('.pv-btn', has_text='1:1').click()
    check('1:1 zoom', page.evaluate("() => document.querySelector('.preview.image img').getBoundingClientRect().width") == 320)
    check('zoom label 100%', page.locator('.pv-zoom').inner_text() == '100%')
    page.locator('.pv-btn', has_text='Fit').click()
    check('fit again', page.locator('.pv-zoom').inner_text() == 'Fit')
    page.screenshot(path='/tmp/shots/80-image.png')

    # --- SVG (scripts must not run) ---
    page.locator('.tree .row:has-text("icon.svg")').click()
    page.wait_for_selector('.tab.on:has-text("icon.svg")')
    page.wait_for_function("() => { const i = document.querySelector('.preview.image:not([style*=\"none\"]) img'); return i && i.complete && i.naturalWidth > 0; }", timeout=8000)
    check('SVG shown as image', True)
    check('SVG script did not run', page.evaluate("() => window.HACKED") is None)
    page.locator('.preview:visible .pv-btn', has_text='Edit as Text').click()
    page.wait_for_selector('.tab.on:has-text("icon.svg")')
    page.wait_for_timeout(500)
    check('Edit as Text opens the SVG source', '<circle' in page.locator('.cm-content').inner_text())

    # --- PDF ---
    page.locator('.tree .row:has-text("doc.pdf")').click()
    page.wait_for_selector('.tab.on:has-text("doc.pdf")')
    page.wait_for_selector('.preview.pdf iframe')
    src = page.locator('.preview.pdf iframe').get_attribute('src')
    check('PDF opens in a viewer frame', src.startswith('/api/raw?'), src)
    r = page.request.get(BASE + src)
    check('raw PDF served', r.status == 200 and r.headers['content-type'] == 'application/pdf' and r.body()[:5] == b'%PDF-', (r.status, r.headers.get('content-type')))
    check('PDF may be framed by our page only', r.headers.get('x-frame-options') == 'SAMEORIGIN')
    page.screenshot(path='/tmp/shots/81-pdf.png')

    # --- tab switching keeps previews separate; closing removes them ---
    page.locator('.tab', has_text='logo.png').click()
    check('switch back to image', page.locator('.preview.image').first.is_visible() and not page.locator('.preview.pdf').is_visible())
    page.locator('.tab.on .x, .tab.on .tx, .tab.on [title^="Close"]').first.click()
    page.wait_for_timeout(300)
    check('closing a preview tab removes it', page.locator('.preview.image').count() == 0)

    # --- security ---
    other = b.new_context()
    r2 = other.request.get(BASE + src)
    check('raw endpoint needs the session cookie', r2.status == 401, r2.status)
    r3 = page.request.get(BASE + '/api/raw?id=x&path=/etc/passwd')
    check('unknown connection rejected', r3.status == 404, r3.status)
    cid = src.split('id=')[1].split('&')[0]
    r4 = page.request.get(BASE + f'/api/raw?id={cid}&path=/etc/passwd')
    check('only image/PDF types served', r4.status == 415, r4.status)
    check('no JS errors', not errors, errors)
    b.close()

fails = [r for r in results if not r[1]]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)
