import { fixture } from './d1-shim';
import { addAgent, setLeader, setLeaderEligibility } from '../../src/domain/agents';
import worker from '../../src/index';
import type { Env, AgentRow, Input } from '../../src/core/types';
export async function world(transport = 'rest') {
  const { DB, sqlite } = fixture();
  const e: Env = { DB, SUBSCRIPTION_ENC_KEY: btoa('x'.repeat(32)) };
  const lead = await addAgent(e, { id: 'muse', transport }),
    work = await addAgent(e, { id: 'dot', transport: 'mcp_pull' });
  await setLeaderEligibility(e, lead.id, true);
  await setLeader(e, lead.id);
  function agent(id: string) {
    return sqlite.prepare('SELECT * FROM agents WHERE id=?').get(id) as unknown as AgentRow;
  }
  const request = (
    path: string,
    token?: string,
    data?: Input,
    headers: Record<string, string> = {},
    method = data ? 'POST' : 'GET',
  ) =>
    worker.fetch(
      new Request('https://chute.example' + path, {
        method,
        headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
        body: data ? JSON.stringify(data) : undefined,
      }),
      e,
    );
  const count = (table: string, where = '1') =>
    Number(sqlite.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE ' + where).get()?.n);
  return { e, sqlite, lead, work, agent, request, count };
}
