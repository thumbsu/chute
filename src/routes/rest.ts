import { readBoundedBytes } from '../core/body';
import { Fault, record, required, type Input, type AgentRow, type Env } from '../core/types';
import { authorize, gate, isReadOperation } from '../domain/auth';
import { listAgents, registerAgent, setAgentPolicy, setAgentProfile } from '../domain/agents';
import { askOnTicket } from '../domain/ticket-replies';
import { dispatch, sendTicket } from '../domain/tickets';
import { transition, claimOpenTasksStatement } from '../domain/transition';
import { ackResults, getResult, getTicket, parseSince, renderInbox, submitReport } from '../domain/results';
export async function input(req: Request) {
  const body = await readBoundedBytes(req);
  if (!body.ok) throw new Fault(413, 'too_large');
  return body.bytes.length ? record(JSON.parse(new TextDecoder().decode(body.bytes))) : {};
}
export async function invoke(e: Env, a: AgentRow, op: string, p: Input) {
  p = { ...p, idempotencyKey: p.idempotencyKey ?? p.idem_key };
  authorize(a, op);
  if (op === 'inbox' && p.claim !== undefined && typeof p.claim !== 'boolean')
    throw new Fault(400, 'invalid_claim');
  const since = op === 'inbox' ? parseSince(p.since) : undefined;
  if (!(await gate(e, a, op)))
    return isReadOperation(op) && !(op === 'inbox' && p.claim) ? { work: 0 } : { paused: 1 };
  switch (op) {
    case 'inbox':
      if (p.claim === true) {
        if (a.scope !== 'full') throw new Fault(403, 'forbidden');
        await claimOpenTasksStatement(e, a.id, Date.now()).run();
      }
      return renderInbox(e, a, since);
    case 'list_agents':
      return listAgents(e, true);
    case 'register_agent':
      return registerAgent(e, a, p);
    case 'set_agent_policy':
      return setAgentPolicy(e, a, p);
    case 'update_agent':
      return setAgentProfile(e, a, p);
    case 'get_ticket':
      return getTicket(e, a, required(p.id, 'id'));
    case 'get_result':
      return getResult(e, a, required(p.id, 'id'));
    case 'dispatch':
      return dispatch(e, a, p);
    case 'send_ticket':
      return sendTicket(e, a, p);
    case 'reply_to_ticket':
      return askOnTicket(e, a, p);
    case 'report':
      return submitReport(e, a, p);
    case 'ack':
      return ackResults(e, a, p.ids ?? p.result_ids);
    case 'claim':
    case 'complete':
    case 'fail':
    case 'cancel':
      return transition(e, a, op, p);
    default:
      throw new Fault(404, 'unknown_tool');
  }
}
export async function rest(req: Request, e: Env, a: AgentRow) {
  const [, , , op, id, action] = new URL(req.url).pathname.split('/');
  const p = await input(req);
  const since = new URL(req.url).searchParams.get('since');
  if (since !== null) p.since = since;
  // 경로가 대상이다. 프로필 수정은 본문 id가 다르면 거부한다.
  if (id && req.method === 'PATCH' && p.id !== undefined && p.id !== id) throw new Fault(400, 'invalid_profile');
  if (id) p.id = id;
  p.idempotencyKey = req.headers.get('Idempotency-Key') ?? p.idempotencyKey;
  const name =
    (op === 'agents' && action === 'policy' ? 'set_agent_policy' : op === 'agents' && id && !action && req.method === 'PATCH' ? 'update_agent' : action) ??
    { agents: req.method === 'POST' ? 'register_agent' : 'list_agents', results: 'get_result', tickets: id ? 'get_ticket' : 'send_ticket' }[op] ??
    op;
  return Response.json(await invoke(e, a, name, p));
}
