# Claudia

[English](README.md) · **한국어**

SSH로 서버에서 작업하기 위한 아주 가벼운 VS Code 스타일의 macOS 편집기예요.
파일 탐색기, 편집기, 터미널, Git, 포트 전달, Claude Code 채팅 패널이 작은 앱 하나에 들어 있어요.
서버에는 아무것도 설치하지 않아요.

> Claudia는 개인이 만든 비공식 프로젝트이며 Anthropic과 관련이 없어요.
> "Claude"와 "Claude Code"는 Anthropic의 상표예요.

## 기능

- **SSH 중심** — `~/.ssh/config`(Include, ProxyJump, LocalForward, IdentityAgent 등), 키, 에이전트, 비밀번호,
  점프 호스트 비밀번호, known_hosts 확인, 연결 유지와 자동 재접속
- **탐색기와 편집기** — SFTP로 원격 파일 편집(CodeMirror 6), 검색과 빠른 열기, 이미지·PDF 미리보기,
  파일·폴더 용량 표시, 서버 디스크·메모리·부하 요약
- **Claude Code 채팅 패널** — VS Code 확장처럼 생긴 그래픽 패널로, 서버에 설치된 `claude`를 그대로 사용해요.
  - 실시간 답변(마크다운), 접고 펼치는 작업 카드, 수정 내용의 줄 단위 비교
  - 권한 확인 카드(*예* / *예, 앞으로 자동 수정* / *아니요, 대신 이렇게 해줘*), Claude의 질문, 계획 승인
  - 모드: *수정 전에 묻기*, *자동 수정*, *계획 모드*, *권한 건너뛰기* (⇧Tab으로 전환)
  - `@` 파일 언급(탐색기에서 끌어다 놓기 가능), `/` 명령, 이미지 붙여넣기, 모델 선택, Esc로 중지
  - 이전 대화를 기록과 함께 이어서 하기
  
  CLI가 더 편하면 서버 설정에서 *Terminal (Claude Code CLI)*을 고르거나, 분할 메뉴에서 터미널 방식으로 열 수 있어요.
- **터미널** — 상하좌우 자유 분할(드래그로 이동), 접속 시 Claude Code 자동 실행(새 대화·이어서·특정 대화), Remote Control
- **Git** — 변경 목록, 좌우 비교, 스테이지·되돌리기, 커밋, 풀·푸시·페치, 브랜치
- **포트** — VS Code 스타일 포트 화면: 전달 중인 포트, 서버에서 감지된 포트, 이름 붙이기, 자동 시작

Apple Silicon, macOS 11 이상. 채팅 패널을 쓰려면 **서버에** [Claude Code](https://code.claude.com)가 설치되고 로그인되어 있어야 해요.

## 설치

```bash
brew trust --cask devcow85/tap/claudia
brew install --cask devcow85/tap/claudia
```

업데이트: `brew upgrade --cask claudia`

> 아직 애플 공증을 받지 않아서 처음 실행할 때 macOS가 막아요.
> **시스템 설정 → 개인정보 보호 및 보안**에서 **그래도 열기**를 한 번 눌러 주세요.

[Releases](https://github.com/devcow85/claudia/releases)에서 zip을 받아 `Claudia.app`을 응용 프로그램 폴더로 옮겨도 돼요.

## 채팅 패널의 동작 방식

Claudia는 SSH로 서버에서(대화 폴더 안에서)
`claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`를 실행하고,
흘러나오는 메시지를 화면에 그려요. 권한 요청은 제어 메시지로 돌아오고, 패널의 카드에서 답해요.
서버의 로그인 정보, 설정, `CLAUDE.md`, MCP 서버, 훅이 그대로 적용돼요.

## 직접 빌드하기

Apple Silicon 맥, Go 1.25 이상, Node 20 이상이 필요해요.

```bash
./scripts/build-mac.sh 0.9.3      # -> dist/Claudia-0.9.3-mac.zip
```

## 릴리스

`VERSION` 파일에 새 버전을 적고 main에 push하면, GitHub Actions가 앱을 빌드해 릴리스를 만들고
`Casks/claudia.rb`를 갱신해요. (`TAP_TOKEN` 비밀값이 있으면 tap 저장소까지 갱신)

## 라이선스

[MIT](LICENSE) © 2026 devcow85
