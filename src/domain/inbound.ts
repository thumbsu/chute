import { atomic, stmt } from '../core/db';
import { Fault, required, type Env, type HumanChannel, type ParsedInbound } from '../core/types';
import { activeChannels, externalBinding } from './channels';
import { createHumanTask, addHumanMessage } from './tickets';
import { closingStatements } from './transition';
import { admin } from './human';
import { withClaim } from '../core/db';
import { disableAgent, newAgentNameFree } from './agents';
type Command = Extract<ParsedInbound, { key: string }>;
async function previous(e: Env, cmd: Command) {
  return stmt(
    e,
    'SELECT outcome,ticket_id FROM inbound_events WHERE source=? AND event_id=?',
    cmd.source,
    cmd.key,
  ).first();
}
async function command(e: Env, cmd: Command, thread: string | null, channelId: string) {
  const prior = await previous(e, cmd);
  if (prior) return prior;
  const nonce = crypto.randomUUID(),
    now = Date.now(),
    args = [cmd.source, cmd.key, cmd.kind];
  const noop = stmt(
    e,
    "INSERT OR IGNORE INTO inbound_events VALUES(?,?,?,'noop',NULL,?,?)",
    ...args,
    nonce,
    now,
  );
  if (cmd.kind === 'admin') {
    const name = required(cmd.input.command, 'command'),
      id = String(cmd.input.id ?? '');
    if (name === 'disable') return disableAgent(e, required(cmd.input.id, 'id'), cmd);
    if (name === 'agents') return admin(e, 'agents', {});
    // add의 이름 판정은 addAgent와 같은 조각이다(claim과 INSERT 실패 원인을 맞춘다).
    const addName = newAgentNameFree(id, String(cmd.input.display_name ?? id).trim());
    const conditions: Record<string, string> = {
      add: `NOT EXISTS(SELECT 1 FROM agents WHERE id=?) AND ${addName.sql}`,
      token: 'EXISTS(SELECT 1 FROM agents WHERE id=? AND enabled=1)',
      leader: `EXISTS(SELECT 1 FROM agents WHERE id=? AND enabled=1 AND leader_eligible=1 AND scope='full') AND NOT EXISTS(SELECT 1 FROM tickets WHERE to_id=? AND owner_role IS NULL AND status IN ('open','claimed'))`,
      eligible: "EXISTS(SELECT 1 FROM agents WHERE id=? AND scope='full' AND (role='worker' OR ?=1))",
      pause: '1',
      resume: '1',
      ttl: '1',
      channels: '1',
    };
    if (!Object.hasOwn(conditions, name)) throw new Fault(400, 'invalid_command');
    const condition = conditions[name],
      values =
        name === 'eligible'
          ? [id, Number(cmd.input.leader_eligible)]
          : name === 'add'
            ? [id, ...addName.values]
            : Array.from(condition.matchAll(/\?/g), () => id);
    const claim = stmt(
      e,
      `INSERT OR IGNORE INTO inbound_events VALUES(?,?,?,CASE WHEN ${condition} THEN 'applied' ELSE 'noop' END,NULL,?,?)`,
      ...args,
      ...values,
      nonce,
      now,
    );
    // The decision and every write guarded by its nonce commit together.
    try {
      return await withClaim(e, { statement: claim, nonce }, async (scope) => admin(scope, name, cmd.input));
    } catch (error) {
      const replay = await previous(e, cmd);
      if (replay) return replay;
      if (!(error instanceof Fault)) throw error;
      await noop.run();
      return previous(e, cmd);
    }
  }
  const filter = "status IN ('open','claimed') AND (? IS NULL OR thread_id=?) AND (? IS NULL OR id=?)";
  const id = cmd.input.id ?? null,
    params = [thread, thread, id, id];
  if (!thread && !id) throw new Fault(400, 'missing_id');
  const claim = stmt(
    e,
    `INSERT OR IGNORE INTO inbound_events SELECT ?,?,?,'applied',min(id),?,? FROM tickets WHERE ${filter} HAVING count(*)=1`,
    ...args,
    nonce,
    now,
    ...params,
  );
  await atomic(e, [
    claim,
    noop,
    ...closingStatements(
      e,
      'human',
      cmd.kind === 'close' ? 'complete' : 'cancel',
      nonce,
      { ...cmd.input, source: channelId },
      nonce,
      true,
    ),
  ]);
  return previous(e, cmd);
}
export async function inbound(req: Request, e: Env, c: HumanChannel) {
  if (!(await activeChannels(e)).includes(c.id)) throw new Fault(404, 'not_found');
  const cmd = await c.parseInbound(req);
  if (!('key' in cmd)) return new Response(cmd.text);
  const thread = cmd.external ? await externalBinding(e, c.id, cmd.external) : null;
  if (cmd.external && !thread && cmd.kind !== 'task') throw new Fault(409, 'binding_missing');
  const result =
    cmd.kind === 'task'
      ? await createHumanTask(e, cmd.input, c.id, cmd.external ? c.bindStatement(cmd.external) : undefined)
      : cmd.kind === 'message'
        ? await addHumanMessage(e, { ...cmd.input, threadId: thread ?? cmd.input.threadId }, c.id)
        : await command(e, cmd, thread, c.id);
  if (cmd.external && thread && result && 'outcome' in result && result.outcome === 'noop' && c.explainNoop) {
    const tickets = await stmt(
      e,
      "SELECT id,title FROM tickets WHERE thread_id=? AND status IN ('open','claimed') ORDER BY created_at",
      thread,
    ).all<{ id: string; title: string }>();
    await c.explainNoop(
      cmd.external,
      '대상 ID를 확인해 주세요. ' + tickets.results.map((t) => t.id + ' ' + t.title).join('\n'),
    );
  }
  return cmd.source === 'slack_slash'
    ? Response.json(
        { response_type: 'ephemeral', text: JSON.stringify(result) },
        { headers: { 'Cache-Control': 'no-store' } },
      )
    : new Response('ok');
}
