CREATE TABLE agents (
  id            TEXT PRIMARY KEY,              -- 'dot', 'pickle' 같은 짧은 이름. 코드에 박지 않는다
  display_name  TEXT NOT NULL,
  icon_url      TEXT,                          -- 사람 창구에서 비서별 이름·아이콘 표시용
  role          TEXT NOT NULL CHECK (role IN ('leader','worker')),
  transport     TEXT NOT NULL CHECK (transport IN ('mcp_events','mcp_pull','rest','get_only')),
  scope         TEXT NOT NULL CHECK (scope IN ('full','get_only')),
  capabilities  TEXT NOT NULL DEFAULT '[]',     -- JSON 배열: 리더가 배분할 때 보는 특기
  token_hash    TEXT NOT NULL UNIQUE,           -- SHA-256(무작위 256비트 토큰). 원문은 만들 때 한 번만 보인다
  policy        TEXT NOT NULL DEFAULT '{}',     -- {max_per_hour, active_hours:"08-23", allow_local_trigger}. 시간대 Asia/Seoul(KST)
  enabled       INTEGER NOT NULL DEFAULT 1,
  leader_eligible INTEGER NOT NULL DEFAULT 0 CHECK (leader_eligible IN (0, 1)), -- 리더 자격. 새 비서는 0. 리더로 쓸 수 있는지 확인한 관리자만 1로 켠다 (P1)
  created_at    INTEGER NOT NULL,
  revoked_at    INTEGER,
  -- scope와 transport는 양방향으로 묶는다: get_only 토큰은 get_only 전송만, full 토큰은 get_only 전송을 쓰지 않는다 (P1, P8)
  CHECK ((scope = 'get_only' AND transport = 'get_only')
      OR (scope = 'full' AND transport IN ('mcp_events','mcp_pull','rest'))),
  -- 리더는 언제나 자격이 있는 비서다. 지금 리더의 자격을 끄려면 먼저 리더를 바꾼다 (P1)
  CHECK (role = 'worker' OR (enabled = 1 AND scope = 'full' AND transport != 'get_only' AND leader_eligible = 1))
);
-- 단일 리더: 켜진 리더는 하나뿐 (P1)
CREATE UNIQUE INDEX one_leader ON agents(role) WHERE role = 'leader' AND enabled = 1;

CREATE TABLE tickets (
  id                  TEXT PRIMARY KEY,
  parent_id           TEXT REFERENCES tickets(id),  -- 깊이 1단(부모-하위)만
  thread_id           TEXT NOT NULL,                -- 사람 창구 스레드의 뿌리 티켓 id (뿌리면 자기 id)
  kind                TEXT NOT NULL CHECK (kind IN ('task','parent')),
  from_id             TEXT NOT NULL,                -- 'human' 또는 agents.id
  to_id               TEXT NOT NULL,                -- 지금 받는 이(해석한 실제 id)
  owner_role          TEXT CHECK (owner_role IN ('leader')), -- 'leader'면 역할 앞 일: 리더가 바뀌면 함께 옮긴다. NULL이면 그 비서에게 고정. 지금 리더의 @이름으로 온 사람 지시도 'leader' (P2)
  to_alias            TEXT,                         -- 쓴 그대로 ('@leader', '@dot', '@pickle'). 화면과 감사용, 라우팅에 쓰지 않는다
  created_author_type TEXT NOT NULL CHECK (created_author_type IN ('human','agent')),        -- 생성 때 서버가 찍고 바꾸지 않는다 (P3)
  created_trust       TEXT NOT NULL CHECK (created_trust IN ('human_direct','agent_report')), -- 같음
  wake_mode           TEXT NOT NULL DEFAULT 'on_each' CHECK (wake_mode IN ('on_each','on_all_assigned')),
  sealed              INTEGER NOT NULL DEFAULT 0,   -- on_all_assigned 부모: dispatch와 같은 batch에서 1
  dispatch_id         TEXT,                         -- 부모 자격을 얻은 dispatch 호출 id. 서버가 호출마다 새로 만드는 난수. 한 번만 채워지고 하위 삽입의 조건이 된다 (P4)
  last_op_nonce       TEXT,                         -- 마지막 도메인 쓰기에 성공한 호출의 난수
  dispatch_key        TEXT,                         -- '<leader_id>:<Idempotency-Key>'. 재시도와 다른 배분을 가른다 (P4)
  status              TEXT NOT NULL CHECK (status IN ('open','claimed','done','failed','timed_out','cancelled')),
  title               TEXT NOT NULL,                -- 지시 제목. 신뢰도는 created_trust
  body                TEXT,                         -- 지시 본문. 신뢰도는 created_trust
  claim_until         INTEGER,                      -- 임대 만료 시각
  deadline_at         INTEGER NOT NULL,             -- 단독 생성 + 7일, 하위 기본 생성 + 24시간
  close_reason        TEXT,                         -- 'agent_disabled', 'parent_closed', 'all_children_cancelled' 등
  closed_at           INTEGER,
  expires_at          INTEGER,                      -- closed_at + TTL(14일)
  idem_key            TEXT,                         -- 티켓 생성 중복 방지
  source              TEXT,                         -- 들어온 창구 ('api','slack','cli','app:<토큰 id>'). 사람 지시의 행 단위 출처 (P3)
  created_at          INTEGER NOT NULL,
  UNIQUE (from_id, idem_key)
);
CREATE INDEX inbox ON tickets(to_id, status);
CREATE INDEX children ON tickets(parent_id, status);
CREATE UNIQUE INDEX uniq_dispatch_key ON tickets(dispatch_key) WHERE dispatch_key IS NOT NULL;

CREATE TABLE results (                          -- 결과 함: 시킨 쪽이 읽을 결과 (P13)
  id           TEXT PRIMARY KEY,
  ticket_id    TEXT REFERENCES tickets(id),     -- 독립 보고면 NULL일 수 있다
  thread_id    TEXT,
  kind         TEXT NOT NULL CHECK (kind IN ('closed','report','human_task','human_message','final')),
  audience     TEXT NOT NULL CHECK (audience IN ('leader','human')),
  to_id        TEXT,                            -- audience='leader'면 지금 리더 id. 리더 교체 때 미확인분을 옮긴다
  author_id    TEXT NOT NULL,                   -- 'human', agents.id, 또는 'system'
  author_type  TEXT NOT NULL CHECK (author_type IN ('human','agent','system')),                -- 이 행을 쓴 주체 (P3)
  trust        TEXT NOT NULL CHECK (trust IN ('human_direct','agent_report','system_event')), -- 같음. system_event 행은 summary·detail 없이 outcome과 티켓의 close_reason만 가리킨다
  outcome      TEXT,                            -- 'done' | 'failed' | 'timed_out' | 'cancelled' (kind='closed'·'final')
  summary      TEXT,                            -- 5줄 이하 (P12)
  detail       TEXT,
  acked_at     INTEGER,                         -- 리더가 확인하면 채운다. NULL이 미확인
  created_at   INTEGER NOT NULL,
  last_op_nonce TEXT,
  source      TEXT,                            -- 사람 행의 들어온 창구. tickets.source와 같은 값 (P3)
  idem_key     TEXT CHECK (kind = 'report' OR idem_key IS NULL), -- report만 호출자 키 사용
  UNIQUE (author_id, idem_key)
);
CREATE UNIQUE INDEX one_close_result ON results(ticket_id) WHERE kind IN ('closed','final') AND ticket_id IS NOT NULL;
CREATE UNIQUE INDEX one_human_task_result ON results(ticket_id) WHERE kind = 'human_task' AND ticket_id IS NOT NULL;
CREATE INDEX leader_unacked ON results(to_id, acked_at) WHERE audience = 'leader';

CREATE TABLE messages (                         -- 사람이 스레드에 쓴 말 (P14)
  id          TEXT PRIMARY KEY,
  thread_id   TEXT NOT NULL,
  author_id   TEXT NOT NULL,                    -- 언제나 'human'
  author_type TEXT NOT NULL CHECK (author_type = 'human'),
  trust       TEXT NOT NULL CHECK (trust = 'human_direct'),
  source      TEXT NOT NULL,                    -- 들어온 창구 ('slack', 'cli', 'pwa')
  body        TEXT NOT NULL,
  last_op_nonce TEXT,
  idem_key    TEXT UNIQUE,                      -- 예: Slack event_id
  created_at  INTEGER NOT NULL
);

CREATE TABLE inbound_events (                   -- 스레드 제어 및 슬래시 명령. 도메인 함수만 쓴다
  source      TEXT NOT NULL,                    -- slack 또는 slack_slash
  event_id    TEXT NOT NULL,                    -- 각각 Events API event_id 또는 form.trigger_id
  action      TEXT NOT NULL CHECK (action IN ('cancel','close','admin')),
  outcome     TEXT NOT NULL CHECK (outcome IN ('applied','noop')),
  ticket_id   TEXT,                             -- noop 및 티켓 없는 관리 명령이면 NULL
  claim_nonce TEXT NOT NULL,                    -- HTTP 호출마다 새 서버 난수
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (source, event_id)
);

CREATE TABLE subscriptions (                    -- MCP Events 웹훅 구독
  id           TEXT PRIMARY KEY,
  agent_id     TEXT NOT NULL REFERENCES agents(id),
  event_type   TEXT NOT NULL,                   -- 'chute.wake'
  callback_url TEXT NOT NULL,                   -- https만, 사설 주소 거부
  secret_enc   TEXT NOT NULL,                   -- 서명 비밀. Worker secret 키로 암호화해 둔다
  state        TEXT NOT NULL CHECK (state IN ('pending_verify','active','expired','revoked')),
  expires_at   INTEGER NOT NULL                 -- 클라이언트가 갱신하는 TTL
);
-- 리더당 active 구독은 하나 (새 구독이 active가 되면 이전 것은 같은 batch에서 revoked)
CREATE UNIQUE INDEX one_active_sub ON subscriptions(agent_id) WHERE state = 'active';

CREATE TABLE wake_events (                      -- 리더 깨움 보낼 편지함(outbox)
  id           TEXT PRIMARY KEY,
  event_key    TEXT NOT NULL UNIQUE,            -- 'each:<티켓 id>' | 'all:<부모 id>' | 'report:<결과 id>' | 'human:<메시지 id>' | 'human_task:<티켓 id>' (P5)
  reason       TEXT NOT NULL CHECK (reason IN ('each','all_assigned','report','human')),
  result_id    TEXT,                            -- 깨움을 만든 결과 행
  state        TEXT NOT NULL CHECK (state IN ('pending','sending','delivered','skipped','failed','fallback_sent')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_try_at  INTEGER NOT NULL,
  lease_until  INTEGER,
  batch_body TEXT,
  batch_id     TEXT,                            -- 묶음 배달 id = webhook-id
  delivered_to TEXT,                            -- 배달 때 해석한 리더 id
  created_at   INTEGER NOT NULL
);

CREATE TABLE channel_outbox (                   -- 사람 창구로 내보낼 편지함 (P14). 코어는 어느 창구인지 모른다
  id           TEXT PRIMARY KEY,
  event_key    TEXT NOT NULL UNIQUE,            -- 'update:<티켓>:<상태>' | 'notify:<결과 id>' | 'msg:<메시지 id>' | 'wakefail:<batch>'
  kind         TEXT NOT NULL CHECK (kind IN ('update','notify')),
  thread_id    TEXT,
  ref_id       TEXT NOT NULL,                   -- 결과·티켓·메시지 id. 본문은 배달 때 읽는다
  skip_channel TEXT,                            -- 이 사건이 들어온 창구(되울림 방지)
  state        TEXT NOT NULL CHECK (state IN ('pending','sending','delivered','failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_try_at  INTEGER NOT NULL,
  lease_nonce  TEXT,
  lease_until  INTEGER,
  created_at   INTEGER NOT NULL
);

CREATE TABLE channel_bindings (                 -- 어댑터 전용. 코어는 읽지도 쓰지도 않는다
  thread_id          TEXT NOT NULL,             -- 뿌리 티켓 id
  channel_id         TEXT NOT NULL,             -- 'slack', 'pwa' ...
  external_thread_id TEXT NOT NULL,             -- Slack이면 '채널ID:thread_ts'
  PRIMARY KEY (thread_id, channel_id),
  UNIQUE (channel_id, external_thread_id)
);

CREATE TABLE delivery_log (
  id INTEGER PRIMARY KEY, outbox TEXT NOT NULL, ref TEXT NOT NULL, attempt INTEGER NOT NULL,
  channel TEXT NOT NULL, status INTEGER, at INTEGER NOT NULL
);

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO settings (key,value) VALUES
  ('global_pause','0'), ('ttl_days','14'), ('child_deadline_hours','24'),
  ('human_channels','[]'), ('quiet_hours',''), ('nudge_after_min','0');

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL, token_endpoint_auth_method TEXT NOT NULL CHECK(token_endpoint_auth_method='none'),
  created_at INTEGER NOT NULL
);
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL, code_challenge TEXT NOT NULL, code_challenge_method TEXT NOT NULL CHECK(code_challenge_method='S256'),
  expires_at INTEGER NOT NULL, used_at INTEGER, redemption_nonce TEXT, resource TEXT NOT NULL
);
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL, revoked_at INTEGER, created_at INTEGER NOT NULL, family_id TEXT NOT NULL, resource TEXT NOT NULL
);
CREATE TABLE oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY, family_id TEXT NOT NULL, client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL,
  replaced_by_hash TEXT, used_at INTEGER, revoked_at INTEGER, resource TEXT NOT NULL
);
CREATE INDEX refresh_by_family ON oauth_refresh_tokens(family_id);
CREATE INDEX refresh_by_agent ON oauth_refresh_tokens(agent_id);
CREATE INDEX tokens_by_family ON oauth_tokens(family_id);
CREATE INDEX tokens_by_agent ON oauth_tokens(agent_id);

CREATE TABLE channel_root_leases (
  channel_id TEXT NOT NULL,thread_id TEXT NOT NULL,nonce TEXT NOT NULL,lease_until INTEGER NOT NULL,
  PRIMARY KEY(channel_id,thread_id)
);
CREATE TABLE channel_receipts (
  event_id TEXT NOT NULL REFERENCES channel_outbox(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL, PRIMARY KEY(event_id,channel_id)
);

CREATE TABLE IF NOT EXISTS worker_email_wakes (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  pending_seq INTEGER,
  sending_nonce TEXT,
  lease_until INTEGER,
  last_sent_at INTEGER NOT NULL DEFAULT 0,
  last_ticket_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS human_tokens (
  id         TEXT PRIMARY KEY,              -- 'agent-chat' 같은 짧은 이름. 관리자만 발급한다
  label      TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT 'human_app' CHECK (scope = 'human_app'),
  token_hash TEXT NOT NULL UNIQUE,          -- SHA-256(무작위 256비트 토큰). 원문은 만들 때 한 번만 보인다
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
