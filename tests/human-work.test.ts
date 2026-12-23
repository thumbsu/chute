import { it, expect, vi, afterEach } from 'vitest';
import { world } from './helpers/world';
import { humanHeaders } from './helpers/access';
import { addHumanToken } from '../src/domain/human-tokens';

afterEach(() => vi.unstubAllGlobals());

it('사람(Access) 경로 /api/human/work는 앱 경로 /api/app/work와 같은 목록을 준다', async () => {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'screen' });
  await w.request('/api/app/tickets', app.token, { to: '@dot', title: '화면에서 맡긴 일', idempotencyKey: 'w1' });
  const viaApp = await w.request('/api/app/work', app.token);
  const headers = await humanHeaders(w.e);
  const viaHuman = await w.request('/api/human/work', undefined, undefined, headers);
  expect(viaHuman.status).toBe(200);
  const list = await viaHuman.json<any[]>();
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ title: '화면에서 맡긴 일', card_state: 'queued', ack: 'sent' });
  expect(list).toEqual(await viaApp.json());
});

it('/api/human/work는 자격이 없으면 401, 앱 토큰이면 403이다', async () => {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'screen' });
  expect((await w.request('/api/human/work')).status).toBe(401);
  expect((await w.request('/api/human/work', app.token)).status).toBe(403);
});
