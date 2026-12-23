import { threadConversation, ticketStatus } from './ticket-replies';
import { cardView } from './cards';
import { rows, stmt, write, commandGuard } from '../core/db';
import { Fault, required, type Env, type Input } from '../core/types';
import { updateAgentProfile, updateAgentPolicy, addAgent, disableAgent, listAgents, rotateToken, setLeader, setLeaderEligibility } from './agents';
import { addHumanToken, disableHumanToken, listHumanTokens, rotateHumanToken } from './human-tokens';
export async function admin(e: Env, name: string, p: Input) {
  switch (name) {
    case 'add':
      return addAgent(e, p);
    case 'agents':
      return listAgents(e);
    case 'leader':
      return setLeader(e, required(p.id, 'id'));
    case 'policy':
      return updateAgentPolicy(e, required(p.id, 'id'), p);
    case 'profile':
      return updateAgentProfile(e, required(p.id, 'id'), p);
    case 'eligible':
      return setLeaderEligibility(e, required(p.id, 'id'), p.leader_eligible);
    case 'disable':
      return disableAgent(e, required(p.id, 'id'));
    case 'token':
      return rotateToken(e, required(p.id, 'id'));
    case 'human_token_list':
      return listHumanTokens(e);
    case 'human_token_add':
      return addHumanToken(e, p);
    case 'human_token_rotate':
      return rotateHumanToken(e, required(p.id, 'id'));
    case 'human_token_disable':
      return disableHumanToken(e, required(p.id, 'id'));
    case 'pause':
    case 'resume':
    case 'child_deadline':
    case 'quiet_hours':
    case 'ttl':
    case 'channels': {
      const key = {
        pause: 'global_pause',
        resume: 'global_pause',
        ttl: 'ttl_days',
        child_deadline: 'child_deadline_hours',
        quiet_hours: 'quiet_hours',
        channels: 'human_channels',
      }[name];
      if (
        name === 'child_deadline' &&
        (!Number.isInteger(p.hours) || Number(p.hours) < 1 || Number(p.hours) > 720)
      )
        throw new Fault(400, 'invalid_deadline_hours');
      if (
        name === 'quiet_hours' &&
        (typeof p.hours !== 'string' || !/^(?:(?:[01]\d|2[0-3])-(?:[01]\d|2[0-4]))?$/.test(p.hours))
      )
        throw new Fault(400, 'invalid_quiet_hours');
      if (name === 'ttl' && (!Number.isSafeInteger(p.days) || Number(p.days) < 1))
        throw new Fault(400, 'invalid_ttl');
      if (name === 'channels' && (!Array.isArray(p.channels) || p.channels.some((c) => c !== 'slack')))
        throw new Fault(400, 'invalid_channels');
      const value = {
        pause: '1',
        resume: '0',
        ttl: String(p.days),
        child_deadline: String(p.hours),
        quiet_hours: String(p.hours),
        channels: JSON.stringify(p.channels),
      }[name];
      await write(
        e,
        stmt(
          e,
          `INSERT INTO settings SELECT ?,? WHERE ${commandGuard(e)} ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
          key,
          value,
        ),
      );
      return { ok: true };
    }
    default:
      throw new Fault(404, 'not_found');
  }
}

export const guideAgent = (e: Env, id: string) =>
  stmt(e, 'SELECT transport,role FROM agents WHERE id=? AND enabled=1', id).first();
// 사람 읽기 응답에서 내부 키를 뺀다(S2). 행 전체를 읽는 반환은 모두 이 함수를 지난다.
const publicRows = (list: any[]) => list.map(({ idem_key, last_op_nonce, dispatch_id, dispatch_key, ...row }) => row);

export async function humanView(e: Env, name: string, id: string) {
  if (name === 'threads') {
    const related = (table: string) =>
      rows(stmt(e, `SELECT * FROM ${table} WHERE thread_id=? ORDER BY created_at,rowid`, id));
    const [storedTickets, results, oldMessages, replies] = await Promise.all([
      rows<any>(stmt(e, 'SELECT * FROM tickets WHERE thread_id=? ORDER BY created_at,rowid', id)),
      related('results'),
      rows<{ created_at: number }>(stmt(e, 'SELECT * FROM messages WHERE thread_id=? ORDER BY created_at,rowid', id)),
      threadConversation(e, id),
    ]);
    // 추가 쿼리 없이 이미 읽은 행으로 카드 상태를 계산한다.
    const closings = new Map<string, any>();
    for (const r of results as any[]) if (r.ticket_id && ['closed', 'final'].includes(r.kind)) closings.set(r.ticket_id, r);
    const askTypes = new Map(replies.map((m: any) => [m.id, m.ask_type ?? null]));
    const tickets = storedTickets.map((t) => {
      const waiting = t.status === 'open' ? t.waiting_question_id : null;
      return {
        ...t,
        status: waiting ? 'waiting_for_reply' : t.status,
        waiting_question_id: waiting,
        ...cardView(t, closings.get(t.id) ?? null, waiting ? (askTypes.get(waiting) ?? null) : null),
      };
    });
    const messages = [...oldMessages, ...replies].sort((a, b) => a.created_at - b.created_at);
    if (!tickets.length && !messages.length && !results.length) throw new Fault(404, 'not_found');
    return { thread_id: id, tickets: publicRows(tickets), results: publicRows(results), messages: publicRows(messages) };
  }
  if (name === 'work') {
    // 앱 작업 피드: 앱이 보낸 건만이 아니라 리더가 에이전트에게 시킨 티켓까지
    // 상태와 종료 결과를 함께 돌려준다. 읽기 전용이며 내부 키(idem/dispatch/nonce)는 내보내지 않는다.
    // 범위(S1): 최근 50건과, 나이와 상관없이 답을 기다리는 작업 전부.
    const list = await rows(
      stmt(
        e,
        `SELECT t.id,t.thread_id,t.parent_id,t.kind,t.from_id,t.to_id,t.created_author_type,t.created_trust,
         ${ticketStatus} AS status,
         CASE WHEN t.status='open' THEN t.waiting_question_id END AS waiting_question_id, t.title,t.body,t.source,t.created_at,t.closed_at,t.close_reason,
         r.id AS result_id,r.outcome AS result_outcome,r.summary AS result_summary,
         r.detail AS result_detail,r.author_id AS result_author_id,r.author_type AS result_author_type,
         r.trust AS result_trust,r.created_at AS result_created_at,
         r.audience AS result_audience,r.acked_at AS result_acked_at,
         t.fetched_at,t.claimed_at,
         (SELECT ask_type FROM ticket_replies WHERE id=t.waiting_question_id) AS ask_type
         FROM tickets t
         LEFT JOIN results r ON r.ticket_id=t.id AND r.kind IN ('closed','final')
         WHERE t.id IN (SELECT id FROM tickets ORDER BY created_at DESC,rowid DESC LIMIT 50)
           OR (t.status='open' AND t.waiting_question_id IS NOT NULL)
         ORDER BY t.created_at DESC,t.rowid DESC`,
      ),
    );
    return publicRows(list.map((t: any) => {
      const {
        result_id,
        result_outcome,
        result_summary,
        result_detail,
        result_author_id,
        result_author_type,
        result_trust,
        result_created_at,
        result_audience,
        result_acked_at,
        ask_type,
        ...ticket
      } = t;
      return {
        ...ticket,
        ...cardView(
          { ...ticket, status: ticket.status === 'waiting_for_reply' ? 'open' : ticket.status },
          result_id ? { audience: result_audience, acked_at: result_acked_at, outcome: result_outcome } : null,
          ask_type,
        ),
        result: result_id
          ? {
              id: result_id,
              outcome: result_outcome,
              summary: result_summary,
              detail: result_detail,
              author_id: result_author_id,
              author_type: result_author_type,
              trust: result_trust,
              created_at: result_created_at,
            }
          : null,
      };
    }));
  }
  const query = name === 'results' ? "SELECT * FROM results WHERE audience='human'" : 'SELECT * FROM tickets';
  return publicRows(await rows(stmt(e, query + ' ORDER BY created_at DESC,rowid DESC LIMIT 50')));
}
