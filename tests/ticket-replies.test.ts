import { afterEach, expect, it, vi } from 'vitest';
import { world } from './helpers/world';
import { addHumanToken } from '../src/domain/human-tokens';
import { deliverEmailWakes } from '../src/domain/email-wakes';
import { admin } from '../src/domain/human';
import { cron } from '../src/domain/cron';
import { humanHeaders } from './helpers/access';
import { dispatch } from '../src/domain/tickets';
import { disableAgent } from '../src/domain/agents';

afterEach(() => vi.unstubAllGlobals());
const morning = Date.parse('2026-12-15T01:00:00Z');
async function setup() {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'app-reply' });
  const create = async (key: string) => {
    const res = await w.request('/api/app/tickets', app.token, {
      to: '@dot', title: '입력 필요한 작업', idempotencyKey: key,
    });
    expect(res.status).toBe(200);
    return (await res.json<{ id: string }>()).id;
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await w.request('/mcp', w.work.token, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    expect(res.status).toBe(200);
    const { result } = await res.json<{ result: { isError?: boolean; structuredContent?: Record<string, unknown> } }>();
    return result;
  };
  return { ...w, app, create, call };
}

it('MCP 질문과 앱 답변이 원래 티켓에 남고 메일로 한 번만 깨운다', async () => {
  const w = await setup();
  await admin(w.e, 'policy', { id: 'dot', email_wake: true });
  const send = vi.fn(async () => {});
  Object.assign(w.e, {
    WAKE_EMAIL: { send }, WAKE_EMAIL_FROM: 'sender@example.test', WAKE_EMAIL_TO: 'owner@example.test',
  });
  const id = await w.create('work');
  await deliverEmailWakes(w.e, morning);
  expect(send).toHaveBeenCalledTimes(1);
  await w.call('inbox', { claim: true });
  const question = { id, body: '저장 위치가 어디예요?', idempotencyKey: 'q-1' };
  const q = await w.call('reply_to_ticket', question);
  expect(q.structuredContent).toMatchObject({ id, thread_id: id, message_id: expect.any(String) });
  expect(await w.call('reply_to_ticket', question)).toEqual(q);
  expect((await w.call('reply_to_ticket', { ...question, body: '바뀐 질문' })).isError).toBe(true);
  expect((await w.call('inbox', { claim: true })).structuredContent).toEqual({ work: 0 });
  expect((await w.call('claim', { id })).isError).toBe(true);
  expect((await w.call('complete', { id, summary: '아직 안 됨' })).isError).toBe(true);
  await deliverEmailWakes(w.e, morning + 5 * 60_000);
  expect(send).toHaveBeenCalledTimes(1);

  const questionId = q.structuredContent?.message_id;
  const feed = await (await w.request('/api/app/work', w.app.token)).json();
  expect(feed).toMatchObject([{ id, status: 'waiting_for_reply', waiting_question_id: questionId, result: null }]);
  const thread = await (await w.request('/api/app/threads/' + id, w.app.token)).json();
  expect(thread).toMatchObject({
    tickets: [{ id, status: 'waiting_for_reply', waiting_question_id: questionId }],
    messages: [{ id: questionId, ticket_id: id, kind: 'question', author_type: 'agent', trust: 'agent_report', body: question.body }],
  });
  const endpoint = '/api/app/tickets/' + id + '/reply';
  const answer = { questionId, body: '보관 폴더를 써줘.', idempotencyKey: 'a-1' };
  const a = await w.request(endpoint, w.app.token, answer);
  expect(a.status).toBe(200);
  const receipt = await a.json();
  expect(receipt).toMatchObject({ id, thread_id: id, message_id: expect.any(String) });
  expect(await (await w.request(endpoint, w.app.token, answer)).json()).toEqual(receipt);
  expect((await w.request(endpoint, w.app.token, { ...answer, idempotencyKey: 'a-2' })).status).toBe(409);
  expect(w.count('tickets')).toBe(1);

  await deliverEmailWakes(w.e, morning + 6 * 60_000);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls).toHaveLength(2);
  await deliverEmailWakes(w.e, morning + 12 * 60_000);
  expect(send).toHaveBeenCalledTimes(2);
  expect((await w.call('inbox', { claim: true })).structuredContent).toMatchObject({ work: 1, tickets: [{ id, status: 'claimed' }] });
  const resumed = await w.call('get_ticket', { id });
  expect(resumed.structuredContent).toMatchObject({
    status: 'claimed', waiting_question_id: null,
    messages: [{ kind: 'question' }, { kind: 'answer', ticket_id: id, question_id: questionId, body: answer.body, trust: 'human_direct' }],
  });
  expect((await w.call('complete', { id, summary: '기록했어요.' })).structuredContent).toMatchObject({ id, status: 'done' });
});

it('다른 티켓의 질문, 옛 질문, 다른 역할의 토큰을 받지 않는다', async () => {
  const w = await setup();
  const id = await w.create('a'), other = await w.create('b');
  await w.call('inbox', { claim: true });
  const ask = { id, body: '질문', idempotencyKey: 'q-1' };
  const q = await w.call('reply_to_ticket', ask);
  const answer = { questionId: q.structuredContent?.message_id, body: '답', idempotencyKey: 'a-1' };
  const endpoint = '/api/app/tickets/' + id + '/reply';
  expect((await w.request('/api/app/tickets/' + other + '/reply', w.app.token, answer)).status).toBe(409);
  expect((await w.request(endpoint, w.work.token, answer)).status).toBe(401);
  expect((await w.request('/api/agent/reply_to_ticket', w.app.token, ask)).status).toBe(403);
  expect((await w.request('/api/agent/reply_to_ticket', w.lead.token, ask)).status).toBe(403);
  expect((await w.request('/api/human/tickets/' + id + '/reply', w.app.token, answer)).status).toBe(403);
  const headers = await humanHeaders(w.e);
  expect((await w.request('/api/human/tickets/' + id + '/reply', undefined, answer, headers)).status).toBe(200);
  await w.call('inbox', { claim: true });
  const next = await w.call('reply_to_ticket', { ...ask, idempotencyKey: 'q-2' });
  expect(next.structuredContent?.message_id).not.toBe(answer.questionId);
  expect((await w.request(endpoint, w.app.token, { ...answer, idempotencyKey: 'late' })).status).toBe(409);
  expect((await w.call('get_ticket', { id: other })).structuredContent).toMatchObject({ messages: [] });
});

it('답변 대기는 임대 만료 및 티켓 시한을 멈추지만 비서 비활성화는 취소한다', async () => {
  const w = await setup();
  const id = await w.create('paused-clock');
  await w.call('inbox', { claim: true });
  const q = await w.call('reply_to_ticket', { id, body: '답이 필요해요', idempotencyKey: 'wait' });
  const later = Date.now() + 8 * 86_400_000;
  await cron(w.e, [], later);
  expect((await w.call('get_ticket', { id })).structuredContent).toMatchObject({ status: 'waiting_for_reply' });
  expect((await w.call('inbox', { claim: true })).structuredContent).toEqual({ work: 0 });
  await disableAgent(w.e, 'dot');
  const endpoint = '/api/app/tickets/' + id + '/reply';
  expect((await w.request(endpoint, w.app.token, {
    questionId: q.structuredContent?.message_id, body: '답', idempotencyKey: 'a',
  })).status).toBe(409);
  expect(await (await w.request('/api/app/work', w.app.token)).json()).toMatchObject([
    { id, status: 'cancelled', waiting_question_id: null },
  ]);
});

it('부모가 닫히면 답변 대기 중인 하위 티켓도 취소된다', async () => {
  const w = await setup();
  const parent = await dispatch(w.e, w.agent('muse'), {
    children: [{ to: 'dot', title: '하위 작업' }], idempotencyKey: 'parent',
  });
  const id = parent.children[0].id;
  await w.call('inbox', { claim: true });
  const q = await w.call('reply_to_ticket', { id, body: '답이 필요해요', idempotencyKey: 'wait' });
  expect(q.isError).toBeUndefined();
  const headers = await humanHeaders(w.e);
  expect((await w.request('/api/human/tickets/' + parent.id + '/close', undefined, {}, headers)).status).toBe(200);
  const feed = await (await w.request('/api/app/work', w.app.token)).json();
  expect(feed).toEqual(expect.arrayContaining([expect.objectContaining({
    id, status: 'cancelled', waiting_question_id: null,
  })]));
});
