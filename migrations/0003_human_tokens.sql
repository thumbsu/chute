-- human_app 토큰 표를 더한다. IF NOT EXISTS라서 새 DB와 기존 DB 모두에 적용해도 된다.
-- tickets.source와 results.source는 0001_init.sql에 이미 있다. 이 파일에 있던
-- `ALTER TABLE ... ADD COLUMN source`는 새 DB에서 실패해서 뺐다. 0001 이전 스키마에서 올리는 DB는
-- 지원하지 않는다(그 DB에는 두 칸을 직접 더한다).
CREATE TABLE IF NOT EXISTS human_tokens (
  id         TEXT PRIMARY KEY,              -- 'agent-chat' 같은 짧은 이름. 관리자만 발급한다
  label      TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT 'human_app' CHECK (scope = 'human_app'),
  token_hash TEXT NOT NULL UNIQUE,          -- SHA-256(무작위 256비트 토큰). 원문은 만들 때 한 번만 보인다
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
