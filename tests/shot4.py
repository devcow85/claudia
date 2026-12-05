from playwright.sync_api import sync_playwright
URL = open('/tmp/app.out').read().split()[0]
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    page = b.new_page(viewport={'width': 1400, 'height': 860})
    page.goto(URL); page.wait_for_selector('.hrow')
    page.screenshot(path='/tmp/shots/50-home-en.png')
    page.locator('.hrow', has_text='testbox').click(); page.get_by_role('button', name='Trust & Connect').click()
    page.wait_for_selector('.ws'); page.wait_for_timeout(800)
    page.locator('.panel-head .icon-btn[title^="Claude settings"]').click(); page.wait_for_selector('.cf-item'); page.wait_for_timeout(300)
    page.screenshot(path='/tmp/shots/51-settings-en.png')
    page.locator('.panel-head .icon-btn[title="Conversations"]').click(); page.wait_for_selector('.sitem'); page.wait_for_timeout(300)
    page.screenshot(path='/tmp/shots/52-chats-en.png')
    b.close()
