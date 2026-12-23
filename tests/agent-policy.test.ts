import { it, expect } from 'vitest';
import { world } from './helpers/world';
import { addHumanToken } from '../src/domain/human-tokens';
import { admin } from '../src/domain/human';
import { setAgentPolicy } from '../src/domain/agents';

const tokenOf = (w: Awaited<ReturnType<typeof world>>, id: string) =>
  admin(w.e, 'token', { id }).then((r: any) => r.token as string);
const rpc = (name: string, args: object) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
const put = (w: Awaited<ReturnType<typeof world>>, token: string, id: string, data: Record<string, unknown>) =>
  w.request(`/api/agent/agents/${id}/policy`, token, data, {}, 'PUT');
const policyOf = (w: Awaited<ReturnType<typeof world>>, id: string) =>
  JSON.parse((w.sqlite.prepare('SELECT policy FROM agents WHERE id=?').get(id) as any).policy);

it('리더 REST는 active_hours를 바꾸고 기존 키를 유지한다', async () => {
  const w = await world();
  await admin(w.e, 'policy', { id: 'dot', email_wake: true });
  const lead = await tokenOf(w, 'muse');
  const r = await put(w, lead, 'dot', { active_hours: '00-24' });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ id: 'dot' });
  expect(policyOf(w, 'dot')).toMatchObject({ active_hours: '00-24', email_wake: true });
  expect((await put(w, lead, 'dot', { max_per_hour: 5 })).status).toBe(200);
  expect(policyOf(w, 'dot')).toMatchObject({ active_hours: '00-24', email_wake: true, max_per_hour: 5 });
});

it('리더 MCP set_agent_policy도 바꾸고 도구 목록에 있다', async () => {
  const w = await world();
  await admin(w.e, 'policy', { id: 'dot', email_wake: true });
  const lead = await tokenOf(w, 'muse');
  const out = await (await w.request('/mcp', lead, rpc('set_agent_policy', { id: 'dot', active_hours: '00-24' }))).json<any>();
  expect(out.result.isError).toBeUndefined();
  expect(out.result.structuredContent).toEqual({ id: 'dot' });
  expect(policyOf(w, 'dot')).toMatchObject({ active_hours: '00-24', email_wake: true });
  const list = await (await w.request('/mcp', lead, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json<any>();
  expect(list.result.tools.map((t: any) => t.name)).toContain('set_agent_policy');
});

it('워커, GET 전용, 앱 토큰은 바꾸지 못한다', async () => {
  const w = await world();
  await admin(w.e, 'add', { id: 'other', transport: 'rest' });
  const worker = await tokenOf(w, 'dot');
  expect((await put(w, worker, 'other', { active_hours: '00-24' })).status).toBe(403);
  const mcp = await (await w.request('/mcp', worker, rpc('set_agent_policy', { id: 'other', active_hours: '00-24' }))).json<any>();
  expect(mcp.result.isError).toBe(true);
  expect(mcp.result.content[0].text).toContain('forbidden');
  await admin(w.e, 'add', { id: 'reader', transport: 'get_only' });
  const reader = await tokenOf(w, 'reader');
  expect((await put(w, reader, 'other', { active_hours: '00-24' })).status).toBe(403);
  const app = await addHumanToken(w.e, { id: 'agent-chat' });
  expect((await put(w, app.token, 'other', { active_hours: '00-24' })).status).toBe(403);
  expect(policyOf(w, 'other').active_hours).toBeUndefined();
});

it('리더 자신, 꺼진 에이전트, 없는 id는 404이고 아무것도 바뀌지 않는다', async () => {
  const w = await world();
  await admin(w.e, 'add', { id: 'gone', transport: 'rest' });
  await admin(w.e, 'disable', { id: 'gone' });
  const lead = await tokenOf(w, 'muse');
  for (const id of ['muse', 'gone', 'nobody']) {
    const r = await put(w, lead, id, { active_hours: '00-24' });
    expect([r.status, (await r.json<any>()).error], id).toEqual([404, 'inactive_agent']);
  }
  expect(policyOf(w, 'muse').active_hours).toBeUndefined();
  expect(policyOf(w, 'gone').active_hours).toBeUndefined();
});

it('잘못된 값은 400이다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  const hours = await put(w, lead, 'dot', { active_hours: '9-18' });
  expect([hours.status, (await hours.json<any>()).error]).toEqual([400, 'invalid_hours']);
  const none = await put(w, lead, 'dot', {});
  expect([none.status, (await none.json<any>()).error]).toEqual([400, 'invalid_policy']);
  expect(policyOf(w, 'dot').active_hours).toBeUndefined();
});

it('허용 밖 키는 400이고 아무것도 바뀌지 않는다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  for (const extra of [{ role: 'leader' }, { transport: 'get_only' }, { token_hash: 'x' }]) {
    const r = await put(w, lead, 'dot', { active_hours: '00-24', ...extra });
    expect([r.status, (await r.json<any>()).error], JSON.stringify(extra)).toEqual([400, 'invalid_policy']);
    const m = await (await w.request('/mcp', lead, rpc('set_agent_policy', { id: 'dot', active_hours: '00-24', ...extra }))).json<any>();
    expect(m.result.isError).toBe(true);
  }
  expect(policyOf(w, 'dot').active_hours).toBeUndefined();
  expect(w.agent('dot')).toMatchObject({ role: 'worker', transport: 'mcp_pull' });
});

it('일시정지 중에는 바꾸지 않는다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  await admin(w.e, 'pause', {});
  expect(await (await put(w, lead, 'dot', { active_hours: '00-24' })).json()).toEqual({ paused: 1 });
  const m = await (await w.request('/mcp', lead, rpc('set_agent_policy', { id: 'dot', active_hours: '00-24' }))).json<any>();
  expect(m.result.isError).toBe(true);
  expect(m.result.content[0].text).toContain('paused');
  expect(policyOf(w, 'dot').active_hours).toBeUndefined();
});

it('호출자가 쓰기 직전에 리더가 아니게 되면 커밋되지 않는다', async () => {
  const w = await world();
  const caller = w.agent('muse');
  w.sqlite.exec("UPDATE agents SET role='worker' WHERE id='muse'");
  await expect(setAgentPolicy(w.e, caller, { id: 'dot', active_hours: '00-24' })).rejects.toMatchObject({
    status: 403,
    message: 'forbidden',
  });
  expect(policyOf(w, 'dot').active_hours).toBeUndefined();
});

it('호출자가 쓰기 직전에 일시정지가 켜지면 커밋되지 않는다', async () => {
  const w = await world();
  const caller = w.agent('muse');
  w.sqlite.exec("INSERT INTO settings VALUES('global_pause','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  expect(await setAgentPolicy(w.e, caller, { id: 'dot', active_hours: '00-24' })).toEqual({ paused: 1 });
  expect(policyOf(w, 'dot').active_hours).toBeUndefined();
});

it('admin policy는 리더 대상도 그대로 바꾼다', async () => {
  const w = await world();
  expect(await admin(w.e, 'policy', { id: 'muse', active_hours: '00-24' })).toEqual({ id: 'muse' });
  expect(policyOf(w, 'muse').active_hours).toBe('00-24');
});
