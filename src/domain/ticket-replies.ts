import { atomic, rows, stmt } from '../core/db';
import { Fault, required, type Env, type AgentRow, type Input } from '../core/types';
import { notPaused } from './policy';
import { sha256Hex } from '../core/crypto';
import { waitForReplyStatement, resumeFromReplyStatement } from './transition';

export const ticketStatus = `CASE WHEN t.status='open' AND t.waiting_question_id IS NOT NULL
  THEN 'waiting_for_reply' ELSE t.status END`;
const ticketReplyView = `SELECT m.id,m.ticket_id,t.thread_id,m.kind,m.question_id,m.author_id,m.source,m.body,m.created_at,m.ask_type,m.decision,m.content_hash,
  CASE m.kind WHEN 'question' THEN 'agent' ELSE 'human' END AS author_type,
  CASE m.kind WHEN 'question' THEN 'agent_report' ELSE 'human_direct' END AS trust
  FROM ticket_replies m JOIN tickets t ON t.id=m.ticket_id`;

export const ticketConversation = (e: Env, id: string) =>
  rows<{ created_at: number }>(stmt(e, ticketReplyView + ' WHERE m.ticket_id=? ORDER BY m.seq', id));

export const threadConversation = (e: Env, id: string) =>
  rows<{ created_at: number }>(stmt(e, ticketReplyView + ' WHERE t.thread_id=? ORDER BY m.seq', id));

function data(p: Input) {
  const id = required(p.id, 'id');
  const body = required(p.body, 'body');
  const key = required(p.idempotencyKey, 'idempotencyKey');
  if (key.length > 200 || body.length > 10_000) throw new Fault(400, 'invalid_reply');
  return { id, body, key };
}
function askTypeOf(p: Input) {
  const askType = p.ask_type ?? p.askType ?? null;
  if (askType !== null && askType !== 'approval') throw new Fault(400, 'invalid_ask_type');
  return askType as 'approval' | null;
}

type ReplyReceipt = {
  id: string; thread_id: string; message_id: string; body: string; question_id: string | null; ask_type: string | null;
  decision: string | null;
};
async function receipt(
  e: Env, id: string, kind: 'question' | 'answer', author: string, source: string,
  key: string, body: string, questionId: string | null, askType: string | null = null,
  decision: string | null = null,
) {
  const entry = await stmt(
    e,
    `SELECT t.id,t.thread_id,m.id AS message_id,m.body,m.question_id,m.ask_type,m.decision
      FROM ticket_replies m JOIN tickets t ON t.id=m.ticket_id
      WHERE t.id=? AND m.kind=? AND m.author_id=? AND m.source=? AND m.idem_key=?`,
    id, kind, author, source, key,
  ).first<ReplyReceipt>();
  if (!entry) return null;
  if (entry.body !== body || entry.question_id !== questionId || entry.ask_type !== askType
    || entry.decision !== decision)
    throw new Fault(409, 'idempotency_conflict');
  return { id: entry.id, thread_id: entry.thread_id, message_id: entry.message_id };
}

export async function askOnTicket(e: Env, a: AgentRow, p: Input) {
  if (a.role !== 'worker' || a.scope !== 'full') throw new Fault(403, 'forbidden');
  const { id, body, key } = data(p);
  const askType = askTypeOf(p);
  const now = Date.now(), msg = crypto.randomUUID();
  await atomic(e, [
    stmt(
      e,
      `INSERT INTO ticket_replies(id,ticket_id,kind,author_id,source,body,idem_key,created_at,ask_type)
      SELECT ?,id,'question',to_id,'agent',?,?,?,? FROM tickets t
      WHERE t.id=? AND t.to_id=? AND t.kind='task' AND t.status='claimed'
        AND t.claim_until>? AND t.deadline_at>? AND t.waiting_question_id IS NULL
        AND EXISTS(SELECT 1 FROM agents a WHERE a.id=t.to_id AND a.enabled=1 AND a.role='worker' AND a.scope='full')
        AND ${notPaused}
      ON CONFLICT DO NOTHING`,
      msg, body, key, now, askType, id, a.id, now, now,
    ),
    waitForReplyStatement(e, id, msg),
  ]);
  const reply = await receipt(e, id, 'question', a.id, 'agent', key, body, null, askType);
  if (reply) return reply;
  if (!(await stmt(e, 'SELECT 1 FROM tickets WHERE id=? AND to_id=?', id, a.id).first()))
    throw new Fault(404, 'not_found');
  throw new Fault(409, 'not_claimed');
}

// 승인 결정(D1): 승인 질문의 답장에서만 받는다. 생략하면 null이고 본문만 기록한다.
async function decisionOf(e: Env, p: Input, id: string, questionId: string) {
  const decision = p.decision ?? null;
  if (decision === null) return { decision: null, contentHash: null };
  if (decision !== 'approved' && decision !== 'rejected') throw new Fault(400, 'invalid_decision');
  const asked = await stmt(
    e,
    "SELECT ask_type,body FROM ticket_replies WHERE id=? AND ticket_id=? AND kind='question'",
    questionId, id,
  ).first<{ ask_type: string | null; body: string }>();
  // 질문이 없으면 아래 기존 경로가 404·409를 정한다. 질문의 ask_type은 바뀌지 않는다.
  if (asked && asked.ask_type !== 'approval') throw new Fault(400, 'invalid_decision');
  // 승인 기록은 승인한 내용(질문 본문)의 해시를 함께 남겨 워커가 API로 검증할 수 있게 한다.
  return { decision, contentHash: asked ? await sha256Hex(asked.body) : null };
}

export async function answerOnTicket(e: Env, p: Input, source: string, app: boolean) {
  const { id, body, key } = data(p);
  const questionId = required(p.questionId, 'questionId');
  const { decision, contentHash } = await decisionOf(e, p, id, questionId);
  const now = Date.now(), msg = crypto.randomUUID();
  await atomic(e, [
    stmt(
      e,
      `INSERT INTO ticket_replies(id,ticket_id,kind,question_id,author_id,source,body,idem_key,created_at,decision,content_hash)
      SELECT ?,t.id,'answer',q.id,'human',?,?,?,?,?,? FROM tickets t
      JOIN ticket_replies q ON q.id=t.waiting_question_id AND q.ticket_id=t.id AND q.kind='question'
      WHERE t.id=? AND q.id=? AND t.status='open'
        AND EXISTS(SELECT 1 FROM agents a WHERE a.id=t.to_id AND a.enabled=1)
        AND ${app ? notPaused : '1'}
      ON CONFLICT DO NOTHING`,
      msg, source, body, key, now, decision, contentHash, id, questionId,
    ),
    resumeFromReplyStatement(e, id, msg, questionId, now),
  ]);
  const reply = await receipt(e, id, 'answer', 'human', source, key, body, questionId, null, decision);
  if (reply) return reply;
  if (!(await stmt(e, 'SELECT 1 FROM tickets WHERE id=?', id).first())) throw new Fault(404, 'not_found');
  throw new Fault(409, 'question_not_waiting');
}
