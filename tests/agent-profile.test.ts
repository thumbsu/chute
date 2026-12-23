import { it, expect } from 'vitest';
import { world } from './helpers/world';
import { addHumanToken } from '../src/domain/human-tokens';
import { admin } from '../src/domain/human';
import { addAgent, listAgents, setAgentProfile } from '../src/domain/agents';
import { addHumanMessage, createHumanTask, sendTicket } from '../src/domain/tickets';
import { human } from '../src/routes/human';
import { buildCliRequest } from '../src/cli/chute';

type W = Awaited<ReturnType<typeof world>>;
const tokenOf = (w: W, id: string) => admin(w.e, 'token', { id }).then((r: any) => r.token as string);
const rpc = (name: string, args: object) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
const patch = (w: W, token: string, id: string, data: Record<string, unknown>) =>
  w.request(`/api/agent/agents/${id}`, token, data, {}, 'PATCH');
const profile = (w: W, id: string) =>
  w.sqlite.prepare('SELECT display_name,icon_url FROM agents WHERE id=?').get(id) as any;
const err = async (r: Response) => [r.status, (await r.json<any>()).error];

it('리더 REST가 이름과 아이콘을 바꾸고 listAgents에 반영된다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  const r = await patch(w, lead, 'dot', { display_name: '  하치 ', icon_url: 'https://img.example/h.png' });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ id: 'dot', display_name: '하치', icon_url: 'https://img.example/h.png' });
  const dot = (await listAgents(w.e)).find((a) => a.id === 'dot');
  expect(dot).toMatchObject({ display_name: '하치' });
  expect(profile(w, 'dot')).toEqual({ display_name: '하치', icon_url: 'https://img.example/h.png' });
  // 한 필드만 보내면 다른 필드는 그대로이고, icon_url null은 아이콘을 지운다.
  expect(await (await patch(w, lead, 'dot', { icon_url: null })).json()).toEqual({
    id: 'dot',
    display_name: '하치',
    icon_url: null,
  });
  expect((await patch(w, lead, 'dot', { display_name: '하치2' })).status).toBe(200);
  expect(profile(w, 'dot')).toEqual({ display_name: '하치2', icon_url: null });
});

it('리더 MCP update_agent도 바꾸고 도구 목록에 있으며 자기 이름도 바꾼다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  const out = await (await w.request('/mcp', lead, rpc('update_agent', { id: 'dot', display_name: '하치' }))).json<any>();
  expect(out.result.isError).toBeUndefined();
  expect(out.result.structuredContent).toEqual({ id: 'dot', display_name: '하치', icon_url: null });
  const self = await (await w.request('/mcp', lead, rpc('update_agent', { id: 'muse', display_name: '아노콩' }))).json<any>();
  expect(self.result.structuredContent).toMatchObject({ id: 'muse', display_name: '아노콩' });
  expect(profile(w, 'muse').display_name).toBe('아노콩');
  const list = await (await w.request('/mcp', lead, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json<any>();
  const tool = list.result.tools.find((t: any) => t.name === 'update_agent');
  expect(tool.description).toBe('leader only: change display_name or icon_url of an enabled agent (self included)');
  expect(tool.inputSchema.properties.icon_url).toEqual({ type: ['string', 'null'] });
});

it('사람 admin PATCH가 같은 구현으로 바꾸고 경로가 Access 보호를 받는다', async () => {
  const w = await world();
  const res = await human(
    new Request('https://chute.example/api/admin/agents/dot', {
      method: 'PATCH',
      body: JSON.stringify({ display_name: '하치', icon_url: 'https://img.example/h.png' }),
    }),
    w.e,
  );
  expect(await res.json()).toEqual({ id: 'dot', display_name: '하치', icon_url: 'https://img.example/h.png' });
  expect(profile(w, 'dot').display_name).toBe('하치');
  // 리더 대상도 admin은 그대로 바꾼다. 인증 없는 PATCH는 404가 아니라 401이다.
  expect(await admin(w.e, 'profile', { id: 'muse', display_name: '아노콩' })).toMatchObject({ display_name: '아노콩' });
  expect(await err(await w.request('/api/admin/agents/dot', undefined, { display_name: 'x' }, {}, 'PATCH'))).toEqual([
    401,
    'unauthorized',
  ]);
  expect(profile(w, 'dot').display_name).toBe('하치');
});

it('CLI rename은 PATCH admin/agents/<id>로 간다', async () => {
  const req = buildCliRequest(['rename', 'dot', '하치', '둘'], { CHUTE_URL: 'https://chute.example' });
  expect([req.method, new URL(req.url).pathname]).toEqual(['PATCH', '/api/admin/agents/dot']);
  expect(await req.json()).toEqual({ display_name: '하치 둘' });
});

it('바꾼 이름으로 티켓을 보낼 수 있다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  await patch(w, lead, 'dot', { display_name: '하치' });
  const ticket = await sendTicket(w.e, w.agent('muse'), { to: '@하치', title: '조사', idempotencyKey: 'k1' });
  expect(w.sqlite.prepare('SELECT to_id FROM tickets WHERE id=?').get(String(ticket.id))).toMatchObject({ to_id: 'dot' });
});

it('겹치는 이름과 예약 이름은 거부되고 아무것도 바뀌지 않는다', async () => {
  const w = await world();
  await addAgent(w.e, { id: 'other', display_name: '쿠리', transport: 'rest' });
  const lead = await tokenOf(w, 'muse');
  for (const name of ['쿠리', 'other', 'muse']) {
    const r = await patch(w, lead, 'dot', { display_name: name });
    expect([r.status, (await r.json<any>()).error], name).toEqual([409, 'display_name_taken']);
    const m = await (await w.request('/mcp', lead, rpc('update_agent', { id: 'dot', display_name: name }))).json<any>();
    expect(m.result.isError).toBe(true);
    expect(m.result.content[0].text).toContain('display_name_taken');
  }
  for (const name of ['leader', 'human', 'system', '   ', 5]) {
    expect(await err(await patch(w, lead, 'dot', { display_name: name })), String(name)).toEqual([400, 'invalid_profile']);
  }
  expect(profile(w, 'dot').display_name).toBe('dot');
  // 자기 id와 같은 이름, 꺼진 에이전트의 이름은 쓸 수 있다.
  expect((await patch(w, lead, 'dot', { display_name: 'dot' })).status).toBe(200);
  await admin(w.e, 'disable', { id: 'other' });
  expect((await patch(w, lead, 'dot', { display_name: '쿠리' })).status).toBe(200);
});

it('워커, GET 전용, 앱 토큰은 바꾸지 못한다', async () => {
  const w = await world();
  await addAgent(w.e, { id: 'reader', transport: 'get_only' });
  const worker = await tokenOf(w, 'dot');
  expect((await patch(w, worker, 'muse', { display_name: 'x' })).status).toBe(403);
  const m = await (await w.request('/mcp', worker, rpc('update_agent', { id: 'muse', display_name: 'x' }))).json<any>();
  expect(m.result.isError).toBe(true);
  expect(m.result.content[0].text).toContain('forbidden');
  expect((await patch(w, await tokenOf(w, 'reader'), 'dot', { display_name: 'x' })).status).toBe(403);
  const app = await addHumanToken(w.e, { id: 'agent-chat' });
  expect((await patch(w, app.token, 'dot', { display_name: 'x' })).status).toBe(403);
  expect([profile(w, 'muse').display_name, profile(w, 'dot').display_name]).toEqual(['muse', 'dot']);
});

it('허용 밖 키, 빈 요청, 잘못된 icon_url은 400이고 아무것도 바뀌지 않는다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  for (const extra of [{ role: 'leader' }, { transport: 'get_only' }, { enabled: 0 }, { policy: {} }, { token_hash: 'x' }]) {
    expect(await err(await patch(w, lead, 'dot', { display_name: '하치', ...extra })), JSON.stringify(extra)).toEqual([
      400,
      'invalid_profile',
    ]);
  }
  expect(await err(await patch(w, lead, 'dot', {}))).toEqual([400, 'invalid_profile']);
  for (const icon_url of ['http://img.example/h.png', 'not a url', 5]) {
    expect(await err(await patch(w, lead, 'dot', { icon_url })), String(icon_url)).toEqual([400, 'invalid_icon']);
  }
  expect(profile(w, 'dot')).toEqual({ display_name: 'dot', icon_url: null });
  expect(w.agent('dot')).toMatchObject({ role: 'worker', transport: 'mcp_pull' });
});

it('꺼진 대상과 없는 id는 404이다', async () => {
  const w = await world();
  await addAgent(w.e, { id: 'gone', transport: 'rest' });
  await admin(w.e, 'disable', { id: 'gone' });
  const lead = await tokenOf(w, 'muse');
  for (const id of ['gone', 'nobody'])
    expect(await err(await patch(w, lead, id, { display_name: '새이름' })), id).toEqual([404, 'inactive_agent']);
  expect(profile(w, 'gone').display_name).toBe('gone');
});

it('일시정지 중에는 바꾸지 않는다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  await admin(w.e, 'pause', {});
  expect(await (await patch(w, lead, 'dot', { display_name: '하치' })).json()).toEqual({ paused: 1 });
  const m = await (await w.request('/mcp', lead, rpc('update_agent', { id: 'dot', display_name: '하치' }))).json<any>();
  expect(m.result.isError).toBe(true);
  expect(m.result.content[0].text).toContain('paused');
  expect(profile(w, 'dot').display_name).toBe('dot');
});

it('호출자가 쓰기 직전에 리더가 아니게 되면 403이고 바뀌지 않는다', async () => {
  const w = await world();
  const caller = w.agent('muse');
  w.sqlite.exec("UPDATE agents SET role='worker' WHERE id='muse'");
  await expect(setAgentProfile(w.e, caller, { id: 'dot', display_name: '하치' })).rejects.toMatchObject({
    status: 403,
    message: 'forbidden',
  });
  expect(profile(w, 'dot').display_name).toBe('dot');
});

it('공백이 든 이름은 400이고 한 토큰 이름으로 멘션하면 그 에이전트에게 간다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  for (const name of ['muse 둘', 'a@b', '@하치'])
    expect(await err(await patch(w, lead, 'dot', { display_name: name })), name).toEqual([400, 'invalid_profile']);
  await expect(addAgent(w.e, { id: 'x1', display_name: 'a b', transport: 'rest' })).rejects.toMatchObject({
    status: 400,
    message: 'invalid_agent',
  });
  expect(profile(w, 'dot').display_name).toBe('dot');
  await patch(w, lead, 'dot', { display_name: '하치' });
  const t = (await createHumanTask(w.e, { title: '일', idempotencyKey: 'm1', to: 'muse' }, 'api')) as { id: string };
  await addHumanMessage(w.e, { threadId: t.id, body: '@하치 둘 확인', idempotencyKey: 'm2' }, 'api');
  expect(w.sqlite.prepare("SELECT to_id FROM tickets WHERE body='@하치 둘 확인'").get()).toMatchObject({ to_id: 'dot' });
});

it('본문 id가 경로 id와 다르면 400이고 같으면 진행한다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  expect(await err(await patch(w, lead, 'dot', { id: 'muse', display_name: '하치' }))).toEqual([400, 'invalid_profile']);
  const bad = await human(
    new Request('https://chute.example/api/admin/agents/dot', {
      method: 'PATCH',
      body: JSON.stringify({ id: 'muse', display_name: '하치' }),
    }),
    w.e,
  ).catch((x) => x);
  expect(bad).toMatchObject({ status: 400, message: 'invalid_profile' });
  expect(profile(w, 'dot').display_name).toBe('dot');
  expect(profile(w, 'muse').display_name).toBe('muse');
  expect((await patch(w, lead, 'dot', { id: 'dot', idempotencyKey: 'k', display_name: '하치' })).status).toBe(200);
});

it('호출자가 쓰기 직전에 일시정지가 켜지면 {paused:1}이고 바뀌지 않는다', async () => {
  const w = await world();
  const caller = w.agent('muse');
  w.sqlite.exec("INSERT INTO settings VALUES('global_pause','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  expect(await setAgentProfile(w.e, caller, { id: 'dot', display_name: '하치' })).toEqual({ paused: 1 });
  expect(profile(w, 'dot').display_name).toBe('dot');
});
