#!/bin/bash
# rebuild + restart app, reset server fixture and local known_hosts
set -e
cd /home/claude/web && npx vite build >/dev/null 2>&1
cd /home/claude/gopath/src/lightssh && PATH=/usr/lib/go-1.25/bin:$PATH GOTOOLCHAIN=local GO111MODULE=off GOPATH=/home/claude/gopath:/usr/share/gocode go build -o /tmp/lightssh-linux .
pkill -f lightssh-linux || true; sleep 0.3
rm -f /tmp/localhome/.ssh/known_hosts
sudo rm -rf /home/dev/project
sudo -u dev bash -c 'mkdir -p ~/project/src && cd ~/project && printf "def hello():\n    print(\"안녕 world\")\n\nhello()\n" > src/main.py && printf "# Demo\n\nTODO: write docs\n" > README.md && printf "const x = 1;\n// TODO fix\nconsole.log(x)\n" > src/app.js && head -c 2000 /dev/urandom > blob.bin && ln -s src/main.py link.py'
install -m 755 -D /home/claude/tests/fixtures/fake-claude-chat.py /opt/fakebin/fake-claude-chat && rm -rf /home/dev/bin
install -o dev -g dev -m 644 /home/claude/tests/fixtures/logo.png /home/claude/tests/fixtures/icon.svg /home/claude/tests/fixtures/doc.pdf /home/dev/project/
sudo -u dev bash -c 'cd ~/project && git init -q -b main && git config user.email dev@test && git config user.name Dev && printf "blob.bin\n" > .gitignore && git add -A && git commit -qm init'
# fake claude CLI + sample conversations
printf '#!/bin/sh\necho "FAKE-CLAUDE[$*] cwd=$(pwd)"\ncase "$*" in *remote-control*) echo "Remote Control: https://claude.ai/code/session_TEST123?x=1";; esac\n' | sudo tee /usr/local/bin/claude >/dev/null; sudo chmod 755 /usr/local/bin/claude
sudo rm -rf /home/dev/.claude
sudo -u dev bash -c 'd=~/.claude/projects/-home-dev-project; mkdir -p $d ~/.claude/projects/-home-dev-other
cat > $d/11111111-aaaa-4bbb-8ccc-000000000001.jsonl <<J
{"type":"user","cwd":"/home/dev/project","sessionId":"11111111-aaaa-4bbb-8ccc-000000000001","gitBranch":"main","isMeta":true,"message":{"role":"user","content":"<command-name>/init</command-name>"}}
{"type":"user","cwd":"/home/dev/project","sessionId":"11111111-aaaa-4bbb-8ccc-000000000001","gitBranch":"main","message":{"role":"user","content":"로그인 버그 고쳐줘"}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"네"}]}}
J
cat > $d/22222222-aaaa-4bbb-8ccc-000000000002.jsonl <<J
{"type":"summary","summary":"API 리팩터링","leafUuid":"x"}
{"type":"user","cwd":"/home/dev/project/src","sessionId":"22222222-aaaa-4bbb-8ccc-000000000002","message":{"role":"user","content":[{"type":"text","text":"api 정리해줘"}]}}
{"type":"custom-title","customTitle":"내가 붙인 제목","sessionId":"22222222-aaaa-4bbb-8ccc-000000000002"}
J
echo "{\"type\":\"user\",\"cwd\":\"/home/dev/other\",\"message\":{\"role\":\"user\",\"content\":\"다른 폴더 작업\"}}" > ~/.claude/projects/-home-dev-other/33333333-aaaa-4bbb-8ccc-000000000003.jsonl
touch -d "2 hours ago" $d/11111111-aaaa-4bbb-8ccc-000000000001.jsonl
m=~/.claude/projects/-home-dev/memory; mkdir -p $m/22222222-aaaa-4bbb-8ccc-000000000002
echo "# 선호" > $m/user_preferences.md; echo "# 세션 메모" > $m/22222222-aaaa-4bbb-8ccc-000000000002/notes.md
echo "# 오래된 메모" > $m/old_notes.md; touch -d "40 days ago" $m/old_notes.md'
sudo -u dev bash -c 'grep -q fakeclaude ~/.bashrc || echo "alias claude=/usr/local/bin/claude # fakeclaude" >> ~/.bashrc'
# password-only jump user
id jp >/dev/null 2>&1 || sudo useradd -m -s /bin/bash jp; echo 'jp:jppass456' | sudo chpasswd
# a web service on the server for port-forward tests
pkill -f "http.server 3000" || true
sudo -u dev bash -c 'mkdir -p /tmp/www && echo FORWARD-OK > /tmp/www/index.html && cd /tmp/www && nohup python3 -m http.server 3000 --bind 127.0.0.1 >/dev/null 2>&1 &'
# reset per-run local config
cat > /tmp/localhome/.ssh/config <<C
Host *
  ServerAliveInterval 30

Host testbox
  HostName 127.0.0.1
  Port 2222
  User dev
  LocalForward 8090 localhost:3000

Host pwbox
  HostName 127.0.0.1
  Port 2222
  User dev
  IdentityFile ~/.ssh/nonexistent
  IdentitiesOnly yes
C
rm -rf /tmp/localhome/.config
pgrep -f "sshd -f /tmp/sshd_test.conf" >/dev/null || sudo /usr/sbin/sshd -f /tmp/sshd_test.conf
(HOME=/tmp/localhome SSH_AUTH_SOCK= nohup /tmp/lightssh-linux -no-browser -stay -port 47900 > /tmp/app.out 2>&1 &)
sleep 0.8
