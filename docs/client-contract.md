# chute 클라이언트 계약

화면(클라이언트)은 각자 만든다. 이 문서는 화면이 알아야 하는 서버의 약속만 적는다. 상태는 서버만 바꾼다. 클라이언트는 동사를 보내고, 서버가 돌려준 상태를 그대로 보여 준다.

이 문서의 응답 사실은 적합성 고정 파일(`contract/fixtures/*.json`)이나 서버 시험이 확인한다. 오류 코드 표와 앱 경로 표는 `tests/contract-rules.test.ts`가 고정 파일과 대조한다. 에이전트 REST 동사, 인자, 제한은 [reference.md](reference.md)에 있다.

## 계약 버전

- Worker가 만드는 모든 응답에 헤더 `Chute-Contract: 1`이 붙는다. 성공, 오류, 텍스트 응답이 모두 같다(`contract-version.json`). 예시 화면 파일(`/app/*`)은 Worker를 거치지 않는 정적 자산이라 이 헤더가 없다.
- MCP `initialize` 결과의 `_meta`에도 있다: `{"io.github.thumbsu.chute/contractVersion": 1}`.
- `_meta` 키의 이름공간 `io.github.thumbsu.chute`는 프로토콜 이름이다. 어느 도메인에 배포했든 모든 배포가 같은 키를 쓴다.
- JSON 바디에는 버전을 넣지 않는다.
- Worker가 만드는 모든 응답에 서버 배포 버전 헤더 `Chute-Server-Version: <값>`도 붙고, MCP `initialize` 결과의 `_meta`에도 `io.github.thumbsu.chute/serverVersion`으로 같은 값이 있다. 값은 불투명한 문자열이다. 서버에 버전 바인딩이 없으면 `dev`다(`contract-rules` 시험). 값은 코드 배포뿐 아니라 설정이나 비밀값을 바꿀 때도 바뀌고, 점진 배포 중에는 응답마다 다를 수 있다. 클라이언트는 값이 지난번과 다르면 도구 목록을 다시 받는다.
- 클라이언트는 모르는 필드와 모르는 `card_state`를 무시하거나 안전하게 표시한다.
- 클라이언트는 자기가 아는 버전보다 큰 값을 보면 사용자에게 알린다.

## 표면과 토큰

| 표면 | 경로 |
| --- | --- |
| 에이전트 REST | `/api/agent/...` |
| 에이전트 MCP | `POST /mcp` |
| GET 전용 | `/g/<토큰>/...` |
| 사람 앱 | `/api/app/...` |
| 사람 | `/api/human/...` |

- 사람 표면에도 작업 목록 `GET /api/human/work`가 있다(Access 전용, 앱 토큰은 403, 응답은 `GET /api/app/work`와 같은 배열이다).
- 토큰이 없으면 401 `unauthorized`다. 앱 토큰으로 에이전트 경로를 부르면 403 `forbidden`이다.
- 일 맡기기, 메시지, 답의 바디에는 `idempotencyKey`를 넣는다. 재시도에는 같은 키를 쓴다. 인증 방식은 [reference.md](reference.md) 참고.

## 앱이 쓰는 경로

| 하는 일 | 호출 |
| --- | --- |
| 일 맡기기 | `POST /api/app/tickets` |
| 스레드에 메시지 | `POST /api/app/messages` |
| 질문에 답하기 | `POST /api/app/tickets/<id>/reply` |
| 작업 목록 | `GET /api/app/work` |
| 스레드 상세 | `GET /api/app/threads/<id>` |

- 일 맡기기: 바디 예 `{to, title, idempotencyKey}`. 응답은 `{id, threadId}`다.
- 메시지: 바디 예 `{threadId, body, idempotencyKey}`.
- 답하기: 바디 `{questionId, body, idempotencyKey, decision?}`. `questionId`는 작업 항목의 `waiting_question_id`다.

### 읽기 응답

- `GET /api/app/work`는 배열이다. `{work: [...]}` 같은 껍데기가 없다. 최근 50건과, 답을 기다리는 작업 전부를 최신순으로 담는다(서버 시험이 확인한다). 그래서 50건을 넘을 수 있다.
  - 항목 필드: `id`, `thread_id`, `parent_id`, `kind`, `from_id`, `to_id`, `created_author_type`, `created_trust`, `status`, `waiting_question_id`, `title`, `body`, `source`, `created_at`, `closed_at`, `close_reason`, `fetched_at`, `claimed_at`, `card_state`, `ack`, `result`
  - `waiting_question_id`는 질문 대기 중일 때만 값이 있다.
  - `result`는 종료 결과다. 없으면 `null`이다. 있으면 `{id, outcome, summary, detail, author_id, author_type, trust, created_at}`다.
- `GET /api/app/threads/<id>`는 `{thread_id, tickets, results, messages}`다.
  - 질문과 답 메시지(`kind`가 question 또는 answer)의 필드: `id`, `ticket_id`, `thread_id`, `kind`, `question_id`, `author_id`, `source`, `body`, `created_at`, `ask_type`, `decision`, `content_hash`, `author_type`, `trust`
  - `tickets[]`는 작업 항목과 같은 `card_state`, `ack`, `waiting_question_id`를 가진다.
- 이 필드 목록은 고정 파일에 실제로 나온 필드다. 목록에 없는 칸은 계약이 아니다.

## 카드 상태 `card_state`

카드는 티켓 하나다. 값은 서버가 정한다. `get_ticket`, `GET /api/app/work`, 스레드 상세는 같은 값을 준다. 화면 상태는 `card_state`로 정한다.

| `card_state` | 뜻 |
| --- | --- |
| `queued` | 대기. 담당이 아직 claim하지 않았거나, 임대가 풀렸거나, 답을 받아 다시 열림 |
| `in_progress` | 진행 중 |
| `needs_reply` | 답변 필요. 워커가 질문을 남기고 기다림 |
| `needs_approval` | 승인 필요. 워커가 승인 질문을 남기고 기다림 |
| `done` | 완료 |
| `failed_or_held` | 실패나 취소로 끝남. 경우는 `state-transitions.json` 참고 |

### 허용 전이

- 끝난 카드(`done`, `failed_or_held`)는 다시 열리지 않는다.

- 클라이언트는 뒤로 가는 전이가 있다는 것을 전제로 만든다. `in_progress`에서 `queued`로 돌아와도 오류가 아니다. 임대 만료는 `state-transitions.json`의 `lease_expired` 단계다.
- 상태는 `status` 필드도 함께 온다. 질문 대기 중에는 `status`가 `waiting_for_reply`다.
- 사람 경로(`/api/human/tickets/<id>/<동사>`)의 모르는 동사는 404 `not_found`다(`state-transitions.json`).

## 진행 단계 `ack`

`ack`는 카드가 어디까지 갔는지 보여 준다. `card_state`와 함께 서버가 정한다.

| `ack` | 뜻 |
| --- | --- |
| `sent` | 카드가 만들어짐 |
| `fetched` | 담당이 inbox로 읽음 |
| `claimed` | 담당이 claim함 |
| `replied` | 종료 결과가 남음 |
| `delivered_to_leader` | 리더 쪽 확인이 끝남 |

- 예: 리더가 `POST /api/agent/ack`를 `{ids: [결과 id]}`로 부르면 그 결과의 카드가 `delivered_to_leader`가 된다(`ack.json`). 그 밖의 경우는 고정 파일을 따른다.
- 예: 앱이 맡긴 일은 complete 뒤 `replied`에서 멈춘다(`ack.json`). 정상이다.
- 예: 리더가 워커 카드를 취소하면 `card_state`는 `failed_or_held`인데 `ack`는 `sent`다(`ack.json`). 정상이다.
- 임대 만료와 질문 대기에서 `ack`는 `claimed`로 유지된다(`state-transitions.json`).

## inbox 증분(`since`)

리더와 워커는 `GET /api/agent/inbox`로 자기 일을 읽는다.

- 처음에 `since=0`으로 부른다. 응답의 `seq`를 저장하고, 다음부터 직전 `seq`를 `since`로 보낸다.
- 바뀐 것이 없으면 `{changed: false, seq}`만 온다. 목록은 그대로 둔다.
- 바뀌었으면 `{work: N, tickets: [...], results: [...], seq}`가 온다. 일이 없으면 `{work: 0, seq}`다. 목록을 응답대로 바꾼다.
- `seq`는 서버 전체에 하나다. 남의 일이 바뀌어도 `seq`가 오르고 내 일은 그대로일 수 있다. `seq`가 붙은 `{work: 0, seq}`는 정상이다(`since.json`).
- **일시정지**: 관리자가 `pause`하면 `since`를 보내도 `seq` 없는 `{work: 0}`이 온다. 목록과 커서를 모두 그대로 둔다. 비우면 재개 뒤 같은 커서로 `{changed: false}`가 와서 되살릴 수 없다.
- 앱 토큰의 쓰기는 일시정지 중 423 `paused`다(`since.json`). 읽기는 정상이다.
- `since`가 숫자가 아니거나 음수면 400 `invalid_since`다.

## 멘션(현행)

`POST /api/app/messages` 본문 맨 앞의 `@이름` 예는 `mentions.json`에 있다.

- 예: `@leader`는 리더에게 간다. `@dot`처럼 워커 앞이면 그 워커의 inbox에 일이 생긴다.
- 본문 중간의 `@`는 멘션이 아니다.
- 애칭이 둘에게 겹치면 400 `invalid_recipient`다.
- 모르는 이름은 거절하지 않는다.
- 2차 예정: 모르는 이름 거절.

## 승인 표시와 결정

- 워커가 승인 질문(`ask_type: "approval"`)을 남기면 카드가 `needs_approval`이 된다. 답하면 `queued`로 돌아온다(`approval.json`).
- 사람의 답에 선택 필드 `decision`을 붙일 수 있다: `"approved"` 또는 `"rejected"`. 승인 질문의 답에만 붙인다. 생략하면 본문만 기록하고 `null`이다.
- 다른 값이거나 승인 질문이 아닌 질문에 붙이면 400 `invalid_decision`이다.
- 같은 키로 다른 `decision`을 보내면 409 `idempotency_conflict`다(`approval.json`).
- `rejected`로 답해도 카드는 `approved`와 같이 `queued`로 돌아온다(`approval.json`).
- 표시는 스레드 상세 `messages[]`에서 그 답 행의 `decision`으로 정한다. 질문 행은 `null`이다. 승인·거절 답 행의 `content_hash`는 승인한 질문 본문의 SHA-256 해시로, 워커가 승인 내용을 검증할 때 쓴다.

## 중복 방지

- 리더 `send_ticket`에 `source_ticket_id`(근거)를 주면 같은 근거와 같은 담당의 열린 카드는 하나다. 이미 있으면 다른 키로 보내도 새로 만들지 않고 `{id, duplicate: true}`를 돌려준다. 화면은 같은 카드로 합친다(`duplicates.json`).
- 카드가 닫힌 뒤에는 막지 않는다. 새 키로 보내면 새 카드다.

## 오류 응답

REST와 앱 경로는 HTTP 상태 코드와 바디 `{"error": "<코드>"}`다. `hint`가 있을 수 있다. MCP 도구 안에서 서버 예외가 나면 HTTP 500과 최상위 `{"error": "internal_error"}`다(`tests/contract-rules.test.ts`의 MCP 500 시험).

아래는 고정 파일에 실제로 나오는 코드다.

| 코드 | HTTP | 뜻 |
| --- | --- | --- |
| `unauthorized` | 401 | 인증 실패. 예: 토큰이 없음 |
| `forbidden` | 403 | 권한 없음. 남의 티켓, 맞지 않는 표면 |
| `not_found` | 404 | 찾을 수 없음. 예: 없는 경로 |
| `invalid_since` | 400 | `since`가 숫자가 아니거나 음수 |
| `invalid_recipient` | 400 | 받는 사람을 정할 수 없음. 예: 애칭이 겹침 |
| `invalid_decision` | 400 | `decision` 값이 틀렸거나 승인 질문이 아님 |
| `not_claimable` | 409 | claim할 수 없는 티켓 |
| `not_claimed` | 409 | claim이 필요함. 예: claim 전에 complete함 |
| `closed` | 409 | 이미 닫힘 |
| `question_not_waiting` | 409 | 대기 중인 질문이 아님 |
| `idempotency_conflict` | 409 | 같은 키에 다른 요청. 예: 다른 `decision` |
| `paused` | 423 | 일시정지 중 앱 쓰기 |

- 화면은 코드 이름으로 분기하고 모르는 코드는 일반 오류로 보인다.
- 409를 받으면 자동 재전송하지 않는다. 작업 목록과 스레드를 다시 읽는다.

## 적합성 통과 절차

서버는 클라이언트를 등록할 때 검사하지 않는다. 클라이언트를 만든 쪽이 아래를 직접 돌려 통과한 뒤 붙인다.

1. 서버 저장소의 `contract/fixtures/*.json`을 받는다. 서버 계약 시험이 실제 서버 응답으로 만든 파일이다. 형식은 [contract/README.md](../contract/README.md)에 있다.
2. 자기 언어로 작은 시험을 짠다. `after.view`가 있는 단계마다 `view`를 화면 상태 매핑에 넣는다. `view.agent`는 `get_ticket` 바디, `view.app`은 `GET /api/app/work`의 그 카드 항목이다. 쓰는 표면의 것을 넣는다.
3. 매핑 결과가 `after.card_state`와 `after.ack`와 같아야 한다. 서버 값을 그대로 보여 주는 것이 정답이다. 서버의 전이 규칙을 다시 구현하지 않는다.
4. `after.cursor`, `after.list`가 있는 단계는 응답을 파일 순서대로 inbox 처리에 넣는다. 처리 뒤 커서와 목록이 같아야 한다. 일시정지 단계에서 목록이 그대로여야 한다.
5. 모든 파일의 모든 단계가 맞고, 서버의 `Chute-Contract` 값이 파일의 `contract_version`과 같으면 통과다.

서버가 계약을 바꾸면 서버 시험이 실패하고, 의도한 변경이면 고정 파일이 다시 쓰인다. 파일이 바뀌면 클라이언트도 다시 돌린다.
