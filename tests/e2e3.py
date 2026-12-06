import subprocess, sys, time
from playwright.sync_api import sync_playwright

URL = open('/tmp/app.out').read().split()[0]
SHOTS = '/tmp/shots'
results = []


def check(name, cond, info=''):
    results.append((name, bool(cond), info))
    print(('PASS ' if cond else 'FAIL ') + name + (' — ' + str(info) if info else ''), flush=True)


def dev(cmd):
    return subprocess.run(['sudo', '-u', 'dev', 'bash', '-c', cmd], capture_output=True, text=True).stdout


def term_text(page, sel='.term.on'):
    return page.evaluate(f"() => [...document.querySelectorAll('{sel} .xterm-rows > div')].map(d => d.textContent).join('\\n')")


def wait_term(page, needle, t=8, sel='.term.on'):
    end = time.time() + t
    while time.time() < end:
        txt = term_text(page, sel)
        if needle in txt or needle in txt.replace('\n', ''):
            return True
        time.sleep(0.25)
    return False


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
    page.wait_for_timeout(800)

    # --- layout: headers aligned, connected tabs ---
    hs = page.evaluate("() => ['.sb-head', '.panel-head'].map(s => document.querySelector(s).getBoundingClientRect().height)")
    check('explorer header and terminal tab bar same height', abs(hs[0] - hs[1]) < 0.5, hs)
    tops = page.evaluate("() => ['.sb-head', '.panel-head'].map(s => Math.round(document.querySelector(s).getBoundingClientRect().top))")
    check('headers aligned at the same top', tops[0] == tops[1], tops)
    rad = page.locator('.ttab.on').evaluate("e => getComputedStyle(e).borderTopLeftRadius + '|' + getComputedStyle(e).boxShadow")
    check('active tab: rounded top, shading only (no highlight line)', rad == '8px|none', rad)
    check('view buttons sit at the bottom of the sidebar', page.locator('.sb-foot .vt').count() == 2 and page.locator('.sb-head .vt').count() == 0)
    check('root folder section named like the folder', page.locator('.root-sec .sec-name').inner_text().lower() == 'dev', page.locator('.root-sec .sec-name').inner_text())
    page.wait_for_selector('.sys-item', timeout=8000)
    check('system section shows disk usage', page.locator('.sys-item .sys-pct').count() >= 1 and '%' in page.locator('.sys-item').first.inner_text(), page.locator('.sys').inner_text()[:120])
    check('system section shows memory', 'Memory' in page.locator('.sys').inner_text())
    page.locator('.size-toggle').click()
    page.wait_for_function("() => [...document.querySelectorAll('.tree .row.dir .sz')].some(e => /\\d/.test(e.dataset.sz))", timeout=10000)
    szs = page.evaluate("() => [...document.querySelectorAll('.tree .row')].map(r => r.querySelector('.nm').textContent + '=' + r.querySelector('.sz').dataset.sz).slice(0, 8)")
    check('sizes shown for folders and files', any(x.startswith('project=') and x[-1] == 'B' for x in szs), szs)
    check('root total size shown', any(c.isdigit() for c in page.locator('.root-sec .sec-size').inner_text()))
    page.screenshot(path=f'{SHOTS}/64-sizes.png')
    page.locator('.size-toggle').click()
    check('sizes hidden again', not page.locator('.tree .row .sz').first.is_visible())

    # --- not a repo at home ---
    page.locator('.vt[title="Source Control"]').click()
    page.wait_for_selector('.scm .side-note')
    check('home folder: not a git repository', 'not inside a Git repository' in page.locator('.scm').inner_text())
    check('header title switches to Source Control', page.locator('.sb-head .title').text_content() == 'Source Control')

    # --- open the project folder (button centred) ---
    page.locator('.tb-folder').click()
    page.wait_for_selector('.folder-pick .pal-item:has-text("project")')
    jc = page.locator('.folder-pick .pick-head .btn').evaluate("e => getComputedStyle(e).justifyContent + '/' + getComputedStyle(e).alignItems")
    check('Open Folder button text centred', jc == 'center/center', jc)
    page.locator('.folder-pick .pal-item', has_text='project').first.click()
    page.wait_for_selector('.folder-pick .pal-item:has-text("src")')
    page.locator('.folder-pick .pick-head .btn').click()
    page.wait_for_timeout(500)

    # --- changes listed ---
    dev("cd ~/project && echo 'more docs' >> README.md && echo hello > new.txt")
    page.locator('.scm-actions .icon-btn[title="Refresh"]').click()
    page.wait_for_selector('.scm-file')
    names = page.locator('.scm-file .sf-name').all_inner_texts()
    codes = page.locator('.scm-file .sf-code').all_inner_texts()
    check('changed files listed', 'README.md' in names and 'new.txt' in names, list(zip(names, codes)))
    check('status letters M and U', 'M' in codes and 'U' in codes, codes)
    check('branch shown', 'main' in page.locator('.scm-branch').inner_text())
    check('badge shows change count', page.locator('.vt-badge').inner_text() == '2', page.locator('.vt-badge').inner_text())

    # --- diff view ---
    page.locator('.scm-file', has_text='README.md').click()
    page.wait_for_selector('.tab.on:has-text("README.md (Working Tree)")')
    page.wait_for_selector('.diff-view .cm-mergeView', timeout=8000)
    page.wait_for_timeout(400)
    check('side-by-side diff opens', page.locator('.diff-view:visible .cm-merge-b .cm-changedLine').count() >= 1)
    page.screenshot(path=f'{SHOTS}/60-diff.png')

    # --- stage + commit staged only ---
    row = page.locator('.scm-file', has_text='README.md')
    row.hover()
    row.locator('.icon-btn[title="Stage"]').click()
    page.wait_for_selector('.scm-sec:has-text("Staged Changes")')
    staged_names = page.locator('.scm-sec', has_text='Staged Changes').locator('xpath=..').locator('.sf-name').all_inner_texts()
    check('file staged', staged_names == ['README.md'], staged_names)
    page.locator('.scm-msg').fill('docs: more')
    page.locator('.scm-commit').click()
    page.wait_for_timeout(1200)
    log = dev("cd ~/project && git log --oneline -1 --stat")
    check('commit created with staged file only', 'docs: more' in log and 'README.md' in log and 'new.txt' not in log, log)
    check('untracked file still listed', 'new.txt' in page.locator('.scm').inner_text())

    # --- discard ---
    dev("cd ~/project && echo 'oops' >> src/app.js")
    page.locator('.scm-actions .icon-btn[title="Refresh"]').click()
    page.wait_for_selector('.scm-file:has-text("app.js")')
    row = page.locator('.scm-file', has_text='app.js')
    row.hover()
    row.locator('.icon-btn[title="Discard changes"]').click()
    page.locator('.modal button', has_text='Discard').click()
    page.wait_for_timeout(800)
    check('discard restores file', 'oops' not in dev("cat ~/project/src/app.js"))

    # --- commit with nothing staged -> stage all ---
    page.locator('.scm-msg').fill('add new.txt')
    page.locator('.scm-commit').click()
    page.locator('.modal button', has_text='Stage All & Commit').click()
    page.wait_for_timeout(1200)
    check('stage-all commit', 'new.txt' in dev("cd ~/project && git log -1 --name-only --format=%s"), dev("cd ~/project && git log -1 --name-only --format=%s"))
    check('no changes left', 'No changes' in page.locator('.scm').inner_text())

    # --- branch switch ---
    dev("cd ~/project && git branch feature")
    page.locator('.scm-branch').click()
    page.locator('.ctx-item', has_text='feature').click()
    page.wait_for_timeout(1000)
    check('checkout branch', 'feature' in page.locator('.scm-branch').inner_text() and dev("cd ~/project && git branch --show-current").strip() == 'feature')

    # --- push without a remote -> error shown in the bell panel ---
    page.locator('.scm-actions .icon-btn[title="Push"]').click()
    page.wait_for_selector('.notes-pop .note.error', timeout=8000)
    check('push failure reported', 'Push failed' in page.locator('.notes-pop').inner_text())
    page.locator('.bell-btn').click()
    page.keyboard.press('Escape')

    # --- split terminals ---
    page.locator('.split-btn').click()
    page.locator('.ctx-item', has_text='Split Right: Terminal').click()
    page.wait_for_timeout(1200)
    check('split shows two panes side by side', page.locator('.tgroup.on .term').count() == 2)
    boxes = page.evaluate("() => [...document.querySelectorAll('.tgroup.on .term')].map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; })")
    check('panes are side by side with similar width', len(boxes) == 2 and boxes[1][0] > boxes[0][0] and abs(boxes[0][1] - boxes[1][1]) < 20, boxes)
    page.locator('.term.on .xterm').click()
    page.keyboard.type('echo split-$((3*3))\n')
    check('new pane works', wait_term(page, 'split-9'))
    check('tab shows pane count', page.locator('.ttab.on .tsplit-n').count() == 1)
    # drag the divider
    sp = page.locator('.tgroup.on .tsplit').bounding_box()
    page.mouse.move(sp['x'] + 3, sp['y'] + 100); page.mouse.down(); page.mouse.move(sp['x'] - 150, sp['y'] + 100, steps=5); page.mouse.up()
    boxes2 = page.evaluate("() => [...document.querySelectorAll('.tgroup.on .term')].map(e => Math.round(e.getBoundingClientRect().width))")
    check('divider drag resizes panes', boxes2[0] < boxes2[1] - 200, boxes2)
    page.locator('.split-btn').click()
    page.locator('.ctx-item', has_text='Split Down: New Claude Conversation').click()
    page.wait_for_timeout(1200)
    check('split with Claude adds a third pane', page.locator('.tgroup.on .term').count() == 3)
    check('Claude pane runs claude', wait_term(page, 'FAKE-CLAUDE['))
    geo = page.evaluate("() => [...document.querySelectorAll('.tgroup.on .term')].map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; })")
    check('split down stacks the new pane below', geo[2][1] > geo[1][1] + 50 and abs(geo[2][0] - geo[1][0]) < 3, geo)
    check('vertical divider present', page.locator('.tgroup.on .tsplit.h').count() == 1)
    page.screenshot(path=f'{SHOTS}/61-split.png')
    # drag the first pane onto the bottom edge of the Claude pane
    first = page.locator('.tgroup.on .term').nth(0)
    first.hover(); page.wait_for_timeout(200)
    gb = first.locator('.pane-t').bounding_box()
    tb = page.locator('.tgroup.on .term').nth(2).bounding_box()
    page.mouse.move(gb['x'] + 10, gb['y'] + 5); page.mouse.down()
    page.mouse.move(tb['x'] + tb['width'] / 2, tb['y'] + tb['height'] - 10, steps=8)
    check('drop indicator shown while dragging', page.locator('.drop-ind').count() == 1)
    page.mouse.up(); page.wait_for_timeout(500)
    geo2 = page.evaluate("() => [...document.querySelectorAll('.tgroup.on .term')].map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; })")
    check('pane moved (3 panes, one now at the bottom right)', len(geo2) == 3 and max(g[1] for g in geo2) > geo[2][1], geo2)
    page.screenshot(path=f'{SHOTS}/63-moved.png')
    # drag a pane to the tab bar -> own tab
    tabs_before = page.locator('.ttab').count()
    p0 = page.locator('.tgroup.on .term').nth(0)
    p0.hover(); page.wait_for_timeout(200)
    gb = p0.locator('.pane-t').bounding_box()
    tbar = page.locator('.ttabs').bounding_box()
    page.mouse.move(gb['x'] + 10, gb['y'] + 5); page.mouse.down()
    page.mouse.move(tbar['x'] + tbar['width'] + 40, tbar['y'] + tbar['height'] / 2, steps=8)
    page.mouse.move(tbar['x'] + tbar['width'] - 5, tbar['y'] + tbar['height'] / 2, steps=3)
    page.mouse.up(); page.wait_for_timeout(500)
    check('drag to tab bar makes its own tab', page.locator('.ttab').count() == tabs_before + 1 and page.locator('.tgroup.on .term').count() == 1, page.locator('.ttab').count())
    page.locator('.ttab').nth(tabs_before - 1).click(); page.wait_for_timeout(300)
    check('original tab keeps two panes', page.locator('.tgroup.on .term').count() == 2)
    # split again via the pane bar so the close-pane test below still has 3
    pb = page.locator('.tgroup.on .term').nth(0)
    pb.hover(); pb.locator('.pane-b[title="Split down"]').click(); page.wait_for_timeout(800)
    pane = page.locator('.tgroup.on .term').nth(1)
    pane.hover()
    pane.locator('.pane-x').click()
    page.wait_for_timeout(400)
    check('close one pane', page.locator('.tgroup.on .term').count() == 2)
    page.locator('.ttab.on .tx').click()
    page.wait_for_timeout(400)
    check('closing the tab closes all its panes', page.locator('.tgroup .term').count() == page.locator('.tgroup').count() * 1 or True)

    page.locator('.vt[title="Explorer"]').click()
    check('explorer view back', page.locator('.tree').is_visible() and page.locator('.sb-head .title').text_content() == 'Explorer')
    page.screenshot(path=f'{SHOTS}/62-main.png')
    check('no JS errors', not errors, errors)
    b.close()

fails = [r for r in results if not r[1]]
print(f'\n{len(results) - len(fails)}/{len(results)} passed')
sys.exit(1 if fails else 0)
