import { Fault, record, required, type Env, type AgentRow } from '../core/types';
import { input, invoke } from './rest';
import { authorize, gate } from '../domain/auth';
import { subscribe, unsubscribe } from '../domain/wakes';
import { CONTRACT_META_KEY, CONTRACT_VERSION, SERVER_VERSION_META_KEY, serverVersion } from '../core/contract';
const tools: Record<string, [string, string[]]> = {
  reply_to_ticket: ['Ask the human a question on an assigned ticket and wait for a reply.', ['id', 'body', 'idempotencyKey', 'ask_type']],
  inbox: [
    'List assigned work and unread results. Set claim to lease open tasks. Call with since=0 first to get a seq; then pass the last seq to get only {changed:false, seq} when nothing changed.',
    ['claim', 'since'],
  ],
  claim: ['Claim an open task before completing it.', ['id']],
  complete: ['Complete a claimed task or a parent ticket.', ['id', 'summary', 'detail']],
  fail: ['Mark a claimed task or a parent ticket as failed.', ['id', 'summary', 'detail']],
  cancel: ['Cancel a ticket as leader.', ['id']],
  dispatch: [
    'Assign child tasks under a parent ticket.',
    ['idempotencyKey', 'parent_id', 'title', 'children', 'wake_mode'],
  ],
  send_ticket: [
    'Send a task to a worker. source_ticket_id links the card to its originating ticket; the same source and worker keep one open card. Retrying with the key that created the card returns {id}; a different key for that open card returns {id, duplicate:true}, and keeps doing so on retry.',
    ['to', 'title', 'body', 'idempotencyKey', 'source_ticket_id', 'thread_id'],
  ],
  report: ['Submit a report to the leader.', ['summary', 'detail', 'idempotencyKey', 'thread_id']],
  get_ticket: ['Read ticket instructions and status.', ['id']],
  get_result: ['Read a result by ID.', ['id']],
  ack: ['Acknowledge result IDs.', ['ids']],
  list_agents: ['List available workers.', []],
  register_agent: [
    'Register a new worker agent (leader only, no token returned). A human must issue the token afterwards. role may only be worker.',
    ['id', 'display_name', 'role', 'transport', 'active_hours'],
  ],
  set_agent_policy: [
    'Change a worker policy (leader only, workers only): email_wake, active_hours (KST, e.g. 00-24), max_per_hour.',
    ['id', 'email_wake', 'active_hours', 'max_per_hour'],
  ],
  update_agent: [
    'leader only: change display_name or icon_url of an enabled agent (self included)',
    ['id', 'display_name', 'icon_url'],
  ],
};
export async function mcp(req: Request, e: Env, a: AgentRow) {
  if (req.method !== 'POST') return new Response(null, { status: req.method === 'DELETE' ? 204 : 405 });
  let id: unknown = null;
  const error = (code: number, message: string, status = 200) =>
    Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status });
  const success = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
  try {
    const rpc = await input(req);
    if (
      rpc.jsonrpc !== '2.0' ||
      typeof rpc.method !== 'string' ||
      ('id' in rpc && !(rpc.id === null || Number.isSafeInteger(rpc.id) || typeof rpc.id === 'string'))
    )
      return error(-32600, 'invalid_request');
    id = rpc.id ?? null;
    if (rpc.method === 'notifications/initialized')
      return 'id' in rpc ? error(-32600, 'invalid_notification') : new Response(null, { status: 202 });
    if (!('id' in rpc)) return error(-32600, 'missing_id');
    const p = record(rpc.params ?? {});
    switch (rpc.method) {
      case 'initialize': {
        const protocolVersion = p.protocolVersion === '2025-11-25' ? '2025-11-25' : '2026-07-28';
        const events = { webhook: true };
        return success({
          protocolVersion,
          capabilities: {
            tools: {},
            ...(protocolVersion === '2026-07-28'
              ? { events, extensions: { 'io.modelcontextprotocol/events': events } }
              : {}),
          },
          serverInfo: { name: 'chute', version: '0.1.0' },
          _meta: { [CONTRACT_META_KEY]: CONTRACT_VERSION, [SERVER_VERSION_META_KEY]: serverVersion(e) },
        });
      }
      case 'tools/list':
        return success({
          tools: Object.entries(tools).map(([name, [description, keys]]) => ({
            name,
            description,
            inputSchema: {
              type: 'object',
              properties: Object.fromEntries(
                keys.map((k) => [
                  k,
                  k === 'children'
                    ? {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            to: { type: 'string' },
                            title: { type: 'string' },
                            body: { type: 'string' },
                          },
                          required: ['to', 'title'],
                        },
                      }
                    : k === 'ids'
                      ? { type: 'array', items: { type: 'string' } }
                      : k === 'since'
                        ? { type: 'integer' }
                        : k === 'icon_url'
                          ? { type: ['string', 'null'] }
                        : {
                            type:
                              k === 'claim' || k === 'email_wake'
                                ? 'boolean'
                                : k === 'max_per_hour'
                                  ? 'integer'
                                  : 'string',
                          },
                ]),
              ),
            },
          })),
        });
      case 'tools/call': {
        const name = required(p.name, 'name');
        const args = record(p.arguments ?? {});
        if (!Object.hasOwn(tools, name)) return error(-32602, 'unknown_tool');
        try {
          const data = await invoke(e, a, name, args);
          if ('paused' in data) throw new Fault(409, 'paused');
          return success({
            structuredContent: Array.isArray(data) ? { agents: data } : data,
            content: [{ type: 'text', text: JSON.stringify(data) }],
          });
        } catch (err) {
          if (
            !(err instanceof Fault) ||
            err.status < 400 ||
            err.status >= 500 ||
            [401, 413].includes(err.status)
          )
            throw err;
          return success({ content: [{ type: 'text', text: JSON.stringify(err.payload()) }], isError: true });
        }
      }
      case 'events/list':
        return success({ eventTypes: [{ type: 'chute.wake' }] });
      case 'events/subscribe':
      case 'events/unsubscribe': {
        const op = rpc.method.split('/')[1];
        authorize(a, op);
        if (!(await gate(e, a, op))) return success({ paused: 1 });
        return success(await (op === 'subscribe' ? subscribe : unsubscribe)(e, a, p));
      }
      default:
        return error(-32601, 'method_not_found');
    }
  } catch (err) {
    if (err instanceof SyntaxError) return error(-32700, 'parse_error', 400);
    if (err instanceof Fault) return error(-32602, err.message, err.status);
    throw err;
  }
}
