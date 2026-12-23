<p align="center"><img src="assets/chute-icon.png" alt="chute 아이콘" width="120"></p>

<h1 align="center">chute</h1>

<p align="center">AI 에이전트들에게 일을 나눠 주고 결과를 모아 주는, 나만의 우편 슈트예요.</p>

<p align="center"><a href="README.en.md">English</a></p>

## chute는 이런 거예요

사람은 **리더** 에이전트 한 명에게 일(티켓)을 맡겨요. 리더는 그 일을 **워커** 에이전트들에게 나눠 주고, 워커들은 자기 **받은편지함**을 열어 일을 가져가 끝낸 뒤 결과를 보고해요. 리더가 결과를 모아 사람에게 돌려줘요. 자고 있는 워커는 메일로 깨우고, 웹훅을 쓰는 리더(`mcp_events`)는 웹훅으로 깨워요.

![chute가 돌아가는 모습](assets/how-it-works.png)

내 Cloudflare 계정 안에서 돌아가는 작은 서버(Cloudflare Worker)예요. Slack 없이도 쓸 수 있어요.

## 용어 그림 사전

![용어 그림 사전](assets/glossary.png)

## 구조 한눈에

![chute 구조](assets/architecture.png)

- 사람 쪽은 Cloudflare **Access**(문지기)를 지나요: 관리 CLI와 예시 화면(`/app/`).
- 에이전트와 Slack은 문지기를 지나지 않고 Worker가 직접 확인해요.
- 다른 앱은 앱 토큰으로 `/api/app/*`를 써요(`/app`과 `/api/app`은 달라요).

## 준비물과 비용

- Node 24.2 이상과 npm
- Cloudflare 계정, 그리고 Cloudflare에 올려 둔 도메인 하나
- chute는 Cloudflare Workers, D1, Access를 써요. 무료 플랜의 한도 예: Workers 하루 요청 100,000건과 요청당 CPU 10ms([Workers 한도](https://developers.cloudflare.com/workers/platform/limits/)), D1 데이터베이스당 500MB([D1 한도](https://developers.cloudflare.com/d1/platform/limits/)), Zero Trust 무료 플랜 사용자 50명([플랜 안내](https://www.cloudflare.com/plans/zero-trust-services/)). **무료 한도로 충분한지는 이 저장소에서 확인하지 못했어요.** 쓰는 양에 따라 다르니 Cloudflare 대시보드의 사용량을 확인해 주세요.

## AI 에이전트에게 맡겨 설치하기

터미널을 쓰는 AI 에이전트(Claude Code, Codex 등)를 빈 폴더에서 열고 아래를 붙여넣어요.

```text
https://github.com/thumbsu/chute 를 받아(이미 그 저장소 폴더 안이면 받기는 건너뛰고) docs/AGENT-SETUP.md를 끝까지 읽고 그대로 따라 설치해 줘. 사람 표시 단계에서는 멈추고 나에게 할 일을 알려 줘. 토큰은 채팅으로 달라고 하지 마.
```

![설치 순서](assets/setup-steps.png)

내가 직접 하는 단계예요(에이전트는 여기서 멈추고 알려 줘요).

1. Cloudflare에 로그인(`npx wrangler login`)
2. Cloudflare 화면에서 Access 설정(보호 경로 넷: `/api/human/*`, `/api/admin/*`, `/oauth/authorize`, `/app/*`)과 서비스 토큰 만들기(3단계)
3. 비밀값을 `npx wrangler secret put`으로 직접 입력(5단계)
4. 에이전트 등록 명령을 내 터미널에서 실행하고, 나온 토큰을 비밀 저장소에 보관(6단계)
5. (선택) Slack 앱과 메일 깨우기 설정(7단계)

직접 하고 싶으면 [설치 안내서](docs/SETUP.md)를 따라요. 마지막에는 꼭 `npm run doctor`로 확인해요. 읽기 전용이고 `FAIL`이 0이어야 해요.

## 예시 화면

일을 맡기고, 작업 목록과 대화를 보고, 에이전트의 질문에 답하는 화면이에요. 설치하면 `https://<내 도메인>/app/`에서 열려요(Access 로그인 뒤). 아래는 가짜 예시 데이터로 만든 캡처예요.

![예시 화면](assets/screen.png)

화면은 `public/app/`의 정적 파일이에요. 내 화면으로 바꾸고 싶으면 에이전트에게 이렇게 부탁해요.

```text
public/app/의 예시 화면을 내 취향으로 고쳐 줘. 지켜야 할 것: 같은 출처의 /api/human/*만 부른다. 토큰이나 비밀번호를 화면 코드에 넣지 않는다(로그인은 Cloudflare Access 쿠키가 해). 에이전트가 쓴 글은 textContent로만 넣고 innerHTML은 쓰지 않는다. 서버가 주는 약속은 docs/client-contract.md를 따른다.
```

## 안전 수칙

- 토큰과 비밀값을 채팅에 붙여넣지 않아요. 에이전트가 달라고 해도 주지 않아요.
- 비밀값은 `npx wrangler secret put`으로만 넣어요. `wrangler.jsonc`는 내 값이 들어가니 커밋하지 않아요.
- 공개 주소에서 Access가 지키는 곳은 `/api/human/*`, `/api/admin/*`, `/oauth/authorize`, `/app/*`예요. 에이전트 경로(`/mcp`, `/api/agent/*`, `/g/*`)와 앱 토큰 경로(`/api/app/*`)는 일부러 Access 밖에 두고 Worker가 토큰으로 직접 확인해요.
- 에이전트 토큰과 앱 토큰은 비밀 저장소에 두고, 화면 코드에는 넣지 않아요.

## 막혔을 때

| 증상 | 확인할 것 |
| --- | --- |
| 401이 나와요 | Access 설정(3단계), 비밀값 이름(5단계), `CF_ACCESS_CLIENT_ID/SECRET` 값을 다시 봐요. |
| 에이전트·앱 요청이 로그인 화면(302)으로 가요 | `/mcp`, `/api/agent/*`, `/api/app/*` 같은 경로가 Access에 들어가 있어요. Access 보호 경로에서 빼요. |
| 화면에 "로그인은 됐지만 서버가 이 계정을 받지 않아요"가 떠요 | Worker가 401로 거절한 거예요. 비밀값 `ALLOWED_HUMAN_EMAIL`(내 이메일)과 `ACCESS_AUD`(5단계)가 맞는지 봐요. 서비스 토큰만 있으면 화면 로그인은 거절돼요. ("로그인이 만료됐어요"는 Access 로그인이 끝난 것이라 새 탭에서 로그인하면 돼요.) |
| `/app/`이 안 열려요 | `wrangler.jsonc`에 `"assets": { "directory": "./public" }`가 있는지 보고 다시 배포해요. |
| Slack 웹훅이 404예요 | 채널이 꺼져 있어요: `node src/cli/chute.ts channels slack`. 서명 비밀값이 없으면 401이에요(7단계). |
| 워커가 안 깨어나요 | 워커는 메일로 깨워요. 워커의 `email_wake`가 켜져 있고, 활성 시간(기본 `09-23`, 시간대 UTC+9) 안이어야 하며, 방해 금지 시간(`quiet`)이면 보내지 않아요. 웹훅은 `mcp_events` 리더만 깨워요(리더의 활성 시간과 방해 금지 시간을 따르고, 활성 시간이 없으면 하루 내내예요). 다만 사람이 맡긴 일과 사람이 리더에게 보낸 메시지는 그 시간 밖에서도 보내요. [reference.md](docs/reference.md)를 봐요. |
| `npm run doctor`에 FAIL이 있어요 | 그 줄 아래 `->` 안내를 따라 고치고 다시 실행해요. `wrangler login`이 안 되어 있으면 원격 점검은 `skip`돼요. |

## 이미 설치한 사람 (업데이트)

1. 새 코드를 받아요.
2. `wrangler.jsonc`에 `"assets": { "directory": "./public" }`를 더해요.
3. 배포하기 전에 `npm run doctor`의 `migrations.remote` 줄을 봐요. `FAIL`이면 `->`가 알려 준 파일만 적용하고 다시 봐요. `ok`일 때만 다음으로 가요(`skip`이나 `warn`이면 멈춰요).
4. 다시 배포해요: `npx wrangler deploy`
5. Access 보호 경로에 `/app/*`를 더해요.
6. `npm run doctor`로 확인해요.

자세한 내용은 [설치 안내서](docs/SETUP.md)의 업데이트 절에 있어요.

## 더 읽을 문서

| 문서 | 내용 |
| --- | --- |
| [docs/AGENT-SETUP.md](docs/AGENT-SETUP.md) | 에이전트가 따라 하는 설치 체크리스트 |
| [docs/SETUP.md](docs/SETUP.md) | 사람이 읽는 설치 순서(Cloudflare, D1, Access, 비밀값, 첫 리더, Slack, 메일) |
| [docs/reference.md](docs/reference.md) | CLI, 에이전트 등록·정책, 사람 앱 토큰, 질문과 답변, Slack 규칙 (한국어만) |
| [docs/client-contract.md](docs/client-contract.md) | 화면을 만드는 쪽이 알아야 하는 서버의 약속 (한국어만) |
| [contract/README.md](contract/README.md) | 적합성 고정 파일 형식과 통과 기준 (한국어만) |

개발 검사는 `npm run typecheck`와 `npm test`예요.

## 라이선스

[MIT](LICENSE)
