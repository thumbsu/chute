import { it, expect } from 'vitest';
import { world } from './helpers/world';
import { addHumanToken } from '../src/domain/human-tokens';
import { admin } from '../src/domain/human';
import { listAgents, registerAgent } from '../src/domain/agents';

const body = { id: 'newbie', display_name: 'Newbie', transport: 'mcp_pull', active_hours: '09-18' };
const tokenOf = (w: Awaited<ReturnType<typeof world>>, id: string) =>
  admin(w.e, 'token', { id }).then((r: any) => r.token as string);
const rpc = (name: string, args: object) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

it('리더 REST 등록은 토큰 없이 성공하고 목록에 보인다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  const r = await w.request('/api/agent/agents', lead, body);
  expect(r.status).toBe(200);
  const data = await r.json<any>();
  expect(data).toMatchObject({ id: 'newbie', token_issued: false });
  expect(data.hint).toContain('node src/cli/chute.ts token newbie');
  expect(data.hint).toContain('scripts/agent-token-to-op.sh newbie');
  expect('token' in data).toBe(false);
  expect(JSON.stringify(data)).not.toMatch(/token_hash/);
  const agent = (await listAgents(w.e)).find((a) => a.id === 'newbie');
  expect(agent).toMatchObject({ role: 'worker', transport: 'mcp_pull', active_hours: '09-18' });
  // 사람이 발급하기 전에는 어떤 토큰으로도 인증되지 않는다
  expect((await w.request('/api/agent/inbox', 'x'.repeat(40))).status).toBe(401);
  const issued = await tokenOf(w, 'newbie');
  expect((await w.request('/api/agent/inbox', issued)).status).toBe(200);
});

it('리더 MCP register_agent도 토큰 없이 성공한다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  const r = await w.request('/mcp', lead, rpc('register_agent', body));
  const out = await r.json<any>();
  expect(out.result.isError).toBeUndefined();
  expect(out.result.structuredContent).toMatchObject({ id: 'newbie', token_issued: false });
  expect('token' in out.result.structuredContent).toBe(false);
  expect(out.result.content[0].text).not.toContain('"token"');
  expect((await listAgents(w.e)).some((a) => a.id === 'newbie')).toBe(true);
  const list = await w.request('/mcp', lead, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  expect((await list.json<any>()).result.tools.map((t: any) => t.name)).toContain('register_agent');
});

it('워커, GET 전용, 앱 토큰은 등록하지 못한다', async () => {
  const w = await world();
  const worker = await tokenOf(w, 'dot');
  expect((await w.request('/api/agent/agents', worker, body)).status).toBe(403);
  const mcp = await (await w.request('/mcp', worker, rpc('register_agent', body))).json<any>();
  expect(mcp.result.isError).toBe(true);
  expect(mcp.result.content[0].text).toContain('forbidden');
  await admin(w.e, 'add', { id: 'reader', transport: 'get_only' });
  const reader = await tokenOf(w, 'reader');
  expect((await w.request('/api/agent/agents', reader, body)).status).toBe(403);
  const app = await addHumanToken(w.e, { id: 'agent-chat' });
  expect((await w.request('/api/agent/agents', app.token, body)).status).toBe(403);
  expect((await listAgents(w.e)).some((a) => a.id === 'newbie')).toBe(false);
});

it('role은 worker만 받는다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  for (const role of ['leader', 'observer', 'root', 1])
    for (const id of ['r1']) {
      const r = await w.request('/api/agent/agents', lead, { ...body, id, role });
      expect(r.status, String(role)).toBe(400);
      expect((await r.json<any>()).error).toBe('invalid_role');
    }
  expect((await w.request('/api/agent/agents', lead, { ...body, id: 'r2', role: 'worker' })).status).toBe(200);
  expect(w.count('agents', "id='r1'")).toBe(0);
});

it('잘못된 transport와 active_hours는 기존 400이고 중복 id는 409다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  const bad = await w.request('/api/agent/agents', lead, { ...body, transport: 'carrier' });
  expect([bad.status, (await bad.json<any>()).error]).toEqual([400, 'invalid_agent']);
  const hours = await w.request('/api/agent/agents', lead, { ...body, active_hours: '9-18' });
  expect([hours.status, (await hours.json<any>()).error]).toEqual([400, 'invalid_hours']);
  expect((await w.request('/api/agent/agents', lead, body)).status).toBe(200);
  const dup = await w.request('/api/agent/agents', lead, body);
  expect([dup.status, (await dup.json<any>()).error]).toEqual([409, 'already_exists']);
});

it('일시정지 중에는 등록하지 않고 paused를 돌려준다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  await admin(w.e, 'pause', {});
  const r = await w.request('/api/agent/agents', lead, body);
  expect(await r.json()).toEqual({ paused: 1 });
  expect(w.count('agents', "id='newbie'")).toBe(0);
});

it('admin add는 여전히 토큰을 돌려준다', async () => {
  const w = await world();
  const r: any = await admin(w.e, 'add', { id: 'manual', transport: 'rest' });
  expect(r.id).toBe('manual');
  expect(typeof r.token).toBe('string');
  expect((await w.request('/api/agent/inbox', r.token)).status).toBe(200);
});

it('호출자가 INSERT 직전에 리더가 아니게 되면 등록이 커밋되지 않는다', async () => {
  const w = await world();
  const caller = w.agent('muse');
  // authorize·gate를 통과한 뒤 리더가 바뀐 상황: 호출자 행만 바꾸고 registerAgent를 직접 부른다
  w.sqlite.exec("UPDATE agents SET role='worker' WHERE id='muse'");
  await expect(registerAgent(w.e, caller, body)).rejects.toMatchObject({ status: 403, message: 'forbidden' });
  expect(w.count('agents', "id='newbie'")).toBe(0);
});

it('호출자가 INSERT 직전에 일시정지가 켜지면 등록이 커밋되지 않는다', async () => {
  const w = await world();
  const caller = w.agent('muse');
  w.sqlite.exec("INSERT INTO settings VALUES('global_pause','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  expect(await registerAgent(w.e, caller, body)).toEqual({ paused: 1 });
  expect(w.count('agents', "id='newbie'")).toBe(0);
  w.sqlite.exec("UPDATE settings SET value='0' WHERE key='global_pause'");
  expect((await registerAgent(w.e, caller, body)).id).toBe('newbie');
  await expect(registerAgent(w.e, caller, body)).rejects.toMatchObject({ status: 409, message: 'already_exists' });
});

it('MCP register_agent는 일시정지 중 HTTP 200에 paused 도구 오류를 돌려준다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  await admin(w.e, 'pause', {});
  const r = await w.request('/mcp', lead, rpc('register_agent', body));
  expect(r.status).toBe(200);
  const out = await r.json<any>();
  expect(out.result.isError).toBe(true);
  expect(out.result.content[0].text).toContain('paused');
  expect(w.count('agents', "id='newbie'")).toBe(0);
});

it('새 에이전트 기본값은 email_wake 켜짐이다', async () => {
  const w = await world();
  await admin(w.e, 'add', { id: 'fresh', transport: 'rest' });
  const policy = JSON.parse(w.sqlite.prepare("SELECT policy FROM agents WHERE id='fresh'").get()!.policy as string);
  expect(policy).toMatchObject({ email_wake: true });
  await admin(w.e, 'add', { id: 'quiet', transport: 'rest', policy: { email_wake: false } });
  const quiet = JSON.parse(w.sqlite.prepare("SELECT policy FROM agents WHERE id='quiet'").get()!.policy as string);
  expect(quiet.email_wake).toBe(false);
});
