-- inbox 변경 번호(seq)와 카드 상태 파생에 쓰는 칸을 더하는 증분 마이그레이션 (0004 관례).
-- 기존 DB와 새 DB 모두 이 파일을 적용한다. 0001_init.sql은 고치지 않는다.
-- seq는 아래 트리거만 올린다(원칙 P1). 잡담과 읽음 표시(fetched_at)는 올리지 않는다(P2).
CREATE TABLE chute_meta (
  id  INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL DEFAULT 0
);
-- 1에서 시작한다: since=0으로 처음 부르는 클라이언트가 적용 전부터 있던 일을 놓치지 않게 한다.
INSERT OR IGNORE INTO chute_meta(id, seq) VALUES (1, 1);

ALTER TABLE tickets ADD COLUMN fetched_at INTEGER;
ALTER TABLE tickets ADD COLUMN claimed_at INTEGER;
ALTER TABLE tickets ADD COLUMN source_ticket_id TEXT;
ALTER TABLE ticket_replies ADD COLUMN ask_type TEXT CHECK (ask_type IS NULL OR ask_type = 'approval');
-- 적용 전부터 claim을 거친 티켓(진행 중, 답변 대기, 질문을 남긴 적 있음)의 ack가 뒤로 물러나 보이지 않게 claim 시각을 채운다.
-- 정확한 시각은 남아 있지 않아 임대 만료 15분 전 또는 생성 시각으로 근사한다. claimed_at은 seq 트리거 대상 칸이 아니다.
UPDATE tickets SET claimed_at = COALESCE(claim_until - 900000, created_at)
WHERE claimed_at IS NULL AND (status = 'claimed' OR waiting_question_id IS NOT NULL
  OR EXISTS (SELECT 1 FROM ticket_replies r WHERE r.ticket_id = tickets.id AND r.kind = 'question'));

-- 같은 근거 지시 + 같은 담당의 열린 카드는 하나(P5). 닫힌 카드는 제외해 실패 뒤 재시도가 막히지 않게 한다.
CREATE UNIQUE INDEX one_open_card_per_source ON tickets(source_ticket_id, to_id)
  WHERE source_ticket_id IS NOT NULL AND status IN ('open', 'claimed');

-- 리더 send_ticket의 별칭 키 메모(P5'): 다른 키로 보낸 중복 요청이 기존 카드를 가리키게 기억한다. 키의 수명은 카드와 같다(카드가 지워지면 함께 사라진다).
CREATE TABLE ticket_send_keys (
  from_id   TEXT NOT NULL,
  idem_key  TEXT NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  PRIMARY KEY (from_id, idem_key)
);

CREATE TRIGGER inbox_seq_tickets_insert AFTER INSERT ON tickets
BEGIN
  UPDATE chute_meta SET seq = seq + 1 WHERE id = 1;
END;

CREATE TRIGGER inbox_seq_tickets_update AFTER UPDATE OF status, to_id, waiting_question_id, kind ON tickets
WHEN OLD.status IS NOT NEW.status OR OLD.to_id IS NOT NEW.to_id
  OR OLD.waiting_question_id IS NOT NEW.waiting_question_id OR OLD.kind IS NOT NEW.kind
BEGIN
  UPDATE chute_meta SET seq = seq + 1 WHERE id = 1;
END;

CREATE TRIGGER inbox_seq_tickets_delete AFTER DELETE ON tickets
WHEN OLD.status IN ('open', 'claimed')
BEGIN
  UPDATE chute_meta SET seq = seq + 1 WHERE id = 1;
END;

CREATE TRIGGER inbox_seq_results_insert AFTER INSERT ON results
WHEN NEW.audience = 'leader'
BEGIN
  UPDATE chute_meta SET seq = seq + 1 WHERE id = 1;
END;

CREATE TRIGGER inbox_seq_results_update AFTER UPDATE OF acked_at, to_id ON results
WHEN OLD.acked_at IS NOT NEW.acked_at OR OLD.to_id IS NOT NEW.to_id
BEGIN
  UPDATE chute_meta SET seq = seq + 1 WHERE id = 1;
END;

CREATE TRIGGER inbox_seq_results_delete AFTER DELETE ON results
WHEN OLD.audience = 'leader' AND OLD.acked_at IS NULL
BEGIN
  UPDATE chute_meta SET seq = seq + 1 WHERE id = 1;
END;

-- 리더 교체와 비활성화는 leaderId가 바뀌어 inbox 내용이 달라진다.
CREATE TRIGGER inbox_seq_agents_update AFTER UPDATE OF role, enabled ON agents
WHEN OLD.role IS NOT NEW.role OR OLD.enabled IS NOT NEW.enabled
BEGIN
  UPDATE chute_meta SET seq = seq + 1 WHERE id = 1;
END;
