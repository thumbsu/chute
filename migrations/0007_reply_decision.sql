-- 승인 질문(ask_type='approval')의 답장에 붙는 사람의 결정을 기록하는 증분 마이그레이션 (0004 관례).
-- 기존 DB와 새 DB 모두 이 파일을 적용한다. 0001_init.sql은 고치지 않는다.
-- 표시와 기록만 한다: 이 칸이 일을 막거나 풀지 않는다. 결정이 없는 답장은 NULL이다.
ALTER TABLE ticket_replies ADD decision TEXT CHECK (decision IS NULL OR decision IN ('approved','rejected'));
