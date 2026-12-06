#!/usr/bin/env python3
# Test stand-in for `claude -p --input-format stream-json --output-format stream-json ...`
# Speaks the same newline-delimited JSON protocol (messages + control requests).
import json, os, sys, time, uuid, select

args = sys.argv[1:]
def arg(name):
    return args[args.index(name) + 1] if name in args else None

mode = arg('--permission-mode') or 'default'
model = arg('--model') or 'fake-sonnet'
sid = arg('--resume') or str(uuid.uuid4())
cwd = os.getcwd()
proj = os.path.expanduser('~/.claude/projects/' + cwd.replace('/', '-'))
os.makedirs(proj, exist_ok=True)
tfile = os.path.join(proj, sid + '.jsonl')
assert '--permission-prompt-tool' in args and arg('--permission-prompt-tool') == 'stdio', 'needs stdio prompts'
open('/tmp/fake-chat-args.txt', 'w').write(' '.join(args))

def out(o):
    sys.stdout.write(json.dumps(o) + '\n'); sys.stdout.flush()

def save(kind, message):
    with open(tfile, 'a') as f:
        f.write(json.dumps({'type': kind, 'message': message, 'cwd': cwd, 'sessionId': sid, 'timestamp': time.strftime('%Y-%m-%dT%H:%M:%SZ')}) + '\n')

pending = []  # lines read while waiting for something else
interrupted = False

def read_line(timeout=None):
    if pending:
        return pending.pop(0)
    if timeout is not None:
        r, _, _ = select.select([sys.stdin], [], [], timeout)
        if not r:
            return None
    ln = sys.stdin.readline()
    if not ln:
        sys.exit(0)
    return ln

def handle_control(m):
    global mode, model, interrupted
    req = m.get('request', {})
    st = req.get('subtype')
    resp = {}
    if st == 'initialize':
        resp = {'commands': [{'name': 'compact', 'description': 'Compact the conversation', 'argumentHint': ''},
                             {'name': 'review', 'description': 'Review a pull request', 'argumentHint': '[pr]'}],
                'models': [{'value': 'default', 'displayName': 'Default (Sonnet)', 'description': 'Recommended'},
                           {'value': 'opus', 'displayName': 'Opus', 'description': 'Most capable'}],
                'account': {}, 'agents': [], 'output_style': 'default', 'available_output_styles': ['default']}
    elif st == 'set_permission_mode':
        mode = req.get('mode'); open('/tmp/fake-chat-mode.txt', 'w').write(mode)
    elif st == 'set_model':
        model = req.get('model') or 'fake-sonnet'; open('/tmp/fake-chat-model.txt', 'w').write(model)
    elif st == 'interrupt':
        interrupted = True
    out({'type': 'control_response', 'response': {'subtype': 'success', 'request_id': m['request_id'], 'response': resp}})

def ask_permission(tool, inp, tool_id):
    rid = 'req-' + uuid.uuid4().hex[:8]
    out({'type': 'control_request', 'request_id': rid, 'request': {'subtype': 'can_use_tool', 'tool_name': tool, 'input': inp, 'tool_use_id': tool_id,
         'permission_suggestions': [{'type': 'addRules', 'rules': [{'toolName': tool}], 'behavior': 'allow', 'destination': 'session'}]}})
    while True:
        ln = read_line()
        m = json.loads(ln)
        if m.get('type') == 'control_response' and m['response'].get('request_id') == rid:
            open('/tmp/fake-chat-last-response.json', 'w').write(json.dumps(m))
            return m['response'].get('response', {})
        if m.get('type') == 'control_request':
            handle_control(m)
            if interrupted:
                return {'behavior': 'deny', 'message': 'interrupted'}
        else:
            pending.append(ln)

def stream_text(text, msg_id, index=0):
    out({'type': 'stream_event', 'event': {'type': 'message_start', 'message': {'id': msg_id, 'role': 'assistant', 'content': []}}, 'session_id': sid, 'parent_tool_use_id': None})
    out({'type': 'stream_event', 'event': {'type': 'content_block_start', 'index': index, 'content_block': {'type': 'text', 'text': ''}}, 'session_id': sid, 'parent_tool_use_id': None})
    for i in range(0, len(text), 12):
        out({'type': 'stream_event', 'event': {'type': 'content_block_delta', 'index': index, 'delta': {'type': 'text_delta', 'text': text[i:i + 12]}}, 'session_id': sid, 'parent_tool_use_id': None})
        time.sleep(0.01)
    out({'type': 'stream_event', 'event': {'type': 'content_block_stop', 'index': index}, 'session_id': sid, 'parent_tool_use_id': None})

def assistant(msg_id, content):
    msg = {'id': msg_id, 'type': 'message', 'role': 'assistant', 'model': model, 'content': content, 'stop_reason': None}
    out({'type': 'assistant', 'message': msg, 'session_id': sid, 'parent_tool_use_id': None})
    save('assistant', msg)

def tool_result(tool_id, content, is_error=False):
    msg = {'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': tool_id, 'content': content, 'is_error': is_error}]}
    out({'type': 'user', 'message': msg, 'session_id': sid, 'parent_tool_use_id': None})
    save('user', msg)

def say(text):
    mid = 'msg_' + uuid.uuid4().hex[:10]
    stream_text(text, mid)
    assistant(mid, [{'type': 'text', 'text': text}])

def use_tool(name, inp, need_permission=True):
    mid = 'msg_' + uuid.uuid4().hex[:10]
    tid = 'toolu_' + uuid.uuid4().hex[:10]
    assistant(mid, [{'type': 'tool_use', 'id': tid, 'name': name, 'input': inp}])
    if need_permission:
        r = ask_permission(name, inp, tid)
    else:
        r = {'behavior': 'allow', 'updatedInput': inp}
    return tid, r

started = False
turns = 0
while True:
    ln = read_line()
    try:
        m = json.loads(ln)
    except Exception:
        continue
    if m.get('type') == 'control_request':
        handle_control(m); continue
    if m.get('type') != 'user':
        continue
    interrupted = False
    t0 = time.time()
    content = m['message']['content']
    text = ' '.join(c.get('text', '') for c in content if c.get('type') == 'text') if isinstance(content, list) else str(content)
    images = [c for c in content if isinstance(content, list) and c.get('type') == 'image']
    if not started:
        out({'type': 'system', 'subtype': 'init', 'session_id': sid, 'cwd': cwd, 'model': model, 'permissionMode': mode,
             'tools': ['Read', 'Edit', 'Bash', 'AskUserQuestion', 'ExitPlanMode'], 'slash_commands': ['compact', 'review']})
        started = True
    save('user', {'role': 'user', 'content': content})
    turns += 1
    low = text.lower()
    if 'edit' in low:
        say("I'll update the README title.")
        inp = {'file_path': os.path.join(cwd, 'README.md'), 'old_string': '# Demo', 'new_string': '# Demo App'}
        auto = mode in ('acceptEdits', 'bypassPermissions')
        tid, r = use_tool('Edit', inp, need_permission=not auto)
        if r.get('behavior') == 'allow':
            p = r.get('updatedInput', inp)['file_path']
            s = open(p).read().replace(inp['old_string'], inp['new_string'], 1)
            open(p, 'w').write(s)
            tool_result(tid, 'The file has been updated successfully.')
            say('Done — the title is now **Demo App**.')
        else:
            tool_result(tid, "The user doesn't want to proceed with this tool use. The tool use was rejected. " + r.get('message', ''), True)
            say('Okay, I left the file unchanged. Reason noted: ' + r.get('message', ''))
    elif 'ask' in low:
        q = {'questions': [{'question': 'Which color theme?', 'header': 'Theme', 'multiSelect': False,
                            'options': [{'label': 'Orange', 'description': 'Warm accent'}, {'label': 'Blue', 'description': 'Cool accent'}]}]}
        tid, r = use_tool('AskUserQuestion', q)
        ans = (r.get('updatedInput') or {}).get('answers', {})
        tool_result(tid, 'User answered: ' + json.dumps(ans), r.get('behavior') != 'allow')
        say('You chose: ' + ans.get('Which color theme?', '(nothing)'))
    elif 'run' in low:
        tid, r = use_tool('Bash', {'command': 'ls -1', 'description': 'List files'})
        if r.get('behavior') == 'allow':
            tool_result(tid, '\n'.join(sorted(os.listdir(cwd))))
            say('Listed the folder.')
        else:
            tool_result(tid, 'rejected', True)
            say('Not running it.')
    elif 'plan' in low:
        tid, r = use_tool('ExitPlanMode', {'plan': '1. Read the code\n2. **Refactor** the parser\n3. Add tests'})
        tool_result(tid, 'approved' if r.get('behavior') == 'allow' else 'keep planning', r.get('behavior') != 'allow')
        say('Plan approved, starting.' if r.get('behavior') == 'allow' else 'Okay, I will keep planning: ' + r.get('message', ''))
    elif 'slow' in low:
        mid = 'msg_' + uuid.uuid4().hex[:10]
        out({'type': 'stream_event', 'event': {'type': 'message_start', 'message': {'id': mid, 'role': 'assistant', 'content': []}}, 'session_id': sid, 'parent_tool_use_id': None})
        out({'type': 'stream_event', 'event': {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}}, 'session_id': sid, 'parent_tool_use_id': None})
        for i in range(200):
            ln2 = read_line(0.05)
            if ln2:
                mm = json.loads(ln2)
                if mm.get('type') == 'control_request':
                    handle_control(mm)
                else:
                    pending.append(ln2)
            if interrupted:
                break
            out({'type': 'stream_event', 'event': {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'tick '}}, 'session_id': sid, 'parent_tool_use_id': None})
        out({'type': 'result', 'subtype': 'error_during_execution' if interrupted else 'success', 'is_error': interrupted, 'session_id': sid, 'duration_ms': int((time.time() - t0) * 1000), 'num_turns': 1, 'total_cost_usd': 0.0})
        continue
    elif 'todo' in low:
        mid = 'msg_' + uuid.uuid4().hex[:10]
        tid = 'toolu_' + uuid.uuid4().hex[:10]
        assistant(mid, [{'type': 'tool_use', 'id': tid, 'name': 'TodoWrite', 'input': {'todos': [
            {'content': 'Write parser', 'status': 'completed', 'activeForm': 'Writing parser'},
            {'content': 'Add tests', 'status': 'in_progress', 'activeForm': 'Adding tests'},
            {'content': 'Ship it', 'status': 'pending', 'activeForm': 'Shipping'}]}}])
        tool_result(tid, 'Todos updated')
        say('Updated the plan.')
    else:
        extra = f' I also see {len(images)} image(s).' if images else ''
        say(f'Echo: {text}\n\n**Bold** and `code`:\n\n```python\nprint("hi")\n```\n\n- one\n- two\n\nModel: {model}, mode: {mode}.{extra}')
    out({'type': 'result', 'subtype': 'success', 'is_error': False, 'session_id': sid, 'result': 'ok',
         'duration_ms': int((time.time() - t0) * 1000), 'num_turns': turns, 'total_cost_usd': 0.0123})
