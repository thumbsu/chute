import { it, expect } from 'vitest';
import { world } from './helpers/world';
import { admin } from '../src/domain/human';

type W = Awaited<ReturnType<typeof world>>;
const tokenOf = (w: W, id: string) => admin(w.e, 'token', { id }).then((r: any) => r.token as string);
const rpc = (name: string, args: object) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
const tooLate = (w: W) => w.count('agents');
const viaAdmin = async (w: W, p: Record<string, unknown>) => {
  try {
    await admin(w.e, 'add', { transport: 'rest', ...p });
    return 'ok';
  } catch (e: any) {
    return e.message as string;
  }
};
const viaLeader = async (w: W, lead: string, p: Record<string, unknown>) => {
  const r = await w.request('/api/agent/agents', lead, { transport: 'mcp_pull', ...p });
  return r.status === 200 ? 'ok' : `${r.status} ${(await r.json<any>()).error}`;
};

it('겹치는 등록은 admin과 리더 모두 display_name_taken이고 아무것도 만들지 않는다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  await admin(w.e, 'profile', { id: 'dot', display_name: '하치' });
  await admin(w.e, 'profile', { id: 'muse', display_name: 'hachi' });
  const before = tooLate(w);
  const cases: Record<string, unknown>[] = [
    { id: 'n1', display_name: '하치' }, // 다른 켜진 에이전트의 표시 이름
    { id: 'n2', display_name: 'dot' }, // 다른 에이전트의 id
    { id: 'hachi' }, // 새 id가 다른 켜진 에이전트의 표시 이름(이름 생략)
    { id: 'hachi', display_name: 'other' }, // 새 id가 표시 이름과 같고 이름은 다름
  ];
  for (const c of cases) {
    expect([c, await viaAdmin(w, c)]).toEqual([c, 'display_name_taken']);
    expect([c, await viaLeader(w, lead, c)]).toEqual([c, '409 display_name_taken']);
  }
  const mcp = await (await w.request('/mcp', lead, rpc('register_agent', { id: 'n3', display_name: '하치', transport: 'mcp_pull' }))).json<any>();
  expect(JSON.stringify(mcp)).toContain('display_name_taken');
  expect(w.count('agents')).toBe(before);
});

it('꺼진 에이전트의 표시 이름과는 겹쳐도 등록되고 같은 id는 already_exists다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  await admin(w.e, 'profile', { id: 'dot', display_name: '하치' });
  await admin(w.e, 'disable', { id: 'dot' });
  expect(await viaAdmin(w, { id: 'n1', display_name: '하치' })).toBe('ok');
  expect(await viaLeader(w, lead, { id: 'n1' })).toBe('409 already_exists');
  expect(await viaAdmin(w, { id: 'dot' })).toBe('already_exists');
  expect(await viaAdmin(w, { id: 'muse', display_name: 'x' })).toBe('already_exists');
});

it('아이콘을 바꾸면 REST·MCP list_agents와 admin agents에 icon_url이 보인다', async () => {
  const w = await world();
  const lead = await tokenOf(w, 'muse');
  const url = 'https://img.example/h.png';
  await admin(w.e, 'profile', { id: 'dot', icon_url: url });
  const rest = await (await w.request('/api/agent/agents', lead)).json<any>();
  const mcp = await (await w.request('/mcp', lead, rpc('list_agents', {}))).json<any>();
  const mcpAgents = JSON.stringify(mcp.result.structuredContent ?? mcp.result.content);
  const agents = (await admin(w.e, 'agents', {})) as any[];
  expect((rest.agents ?? rest).find((a: any) => a.id === 'dot').icon_url).toBe(url);
  expect(mcpAgents).toContain(url);
  expect(agents.find((a) => a.id === 'dot').icon_url).toBe(url);
  expect(agents.find((a) => a.id === 'muse').icon_url).toBeNull();
});
