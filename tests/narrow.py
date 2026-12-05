import sys
from playwright.sync_api import sync_playwright
URL = open('/tmp/app.out').read().split()[0]
W = int(sys.argv[1]) if len(sys.argv) > 1 else 760
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    page = b.new_page(viewport={'width': 1400, 'height': 820})
    page.goto(URL); page.wait_for_selector('.hrow')
    page.locator('.hrow', has_text='testbox').click(); page.get_by_role('button', name='신뢰하고 접속').click()
    page.wait_for_selector('.ws'); page.wait_for_timeout(800)
    page.keyboard.press('Control+p'); page.wait_for_selector('.palette input'); page.keyboard.type('mainpy'); page.wait_for_selector('.pal-item.on'); page.keyboard.press('Enter')
    page.wait_for_selector('.tab.on'); page.wait_for_timeout(300)
    for i in range(2): page.locator('.claude-btn').click()
    page.set_viewport_size({'width': W, 'height': 820}); page.wait_for_timeout(600)
    print(page.evaluate("""() => { const vw = innerWidth; const out = [];
      for (const sel of ['.ws-body','.sidebar','.main','.editor-pane','.panel','.panel-head','.ttabs','.convo-pane','.tabs','.statusbar','.cm-editor','.term.on']) {
        const e = document.querySelector(sel); if (!e) continue; const r = e.getBoundingClientRect();
        out.push(sel + ' L' + Math.round(r.left) + ' R' + Math.round(r.right) + ' W' + Math.round(r.width) + ' sw' + e.scrollWidth); }
      return 'viewport ' + vw + '\\n' + out.join('\\n'); }"""))
    page.screenshot(path=f'/tmp/shots/narrow-{W}.png')
    b.close()
