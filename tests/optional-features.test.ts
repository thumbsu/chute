import { it, expect } from 'vitest';
import { world } from './helpers/world';
import worker from '../src/index';
import { deliverEmailWakes } from '../src/domain/email-wakes';
import { createHumanTask } from '../src/domain/tickets';
import { admin } from '../src/domain/human';

// 선택 기능(Slack, 메일 깨우기, Access 서비스 토큰)의 설정이 하나도 없는 env다. world()의 env는 DB와 구독 암호 키뿐이다.
const bare = (w: Awaited<ReturnType<typeof world>>) => {
  for (const k of [
    'WAKE_EMAIL', 'WAKE_EMAIL_FROM', 'WAKE_EMAIL_TO', 'HUMAN_CHANNELS', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD',
    'ALLOWED_HUMAN_EMAIL', 'ACCESS_SERVICE_TOKEN_ID', 'SLACK_SIGNING_SECRET', 'SLACK_BOT_TOKEN',
    'ALLOWED_TEAM_ID', 'ALLOWED_CHANNEL_ID', 'ALLOWED_USER_ID',
  ] as const)
    expect(w.e[k]).toBeUndefined();
};

it('선택 기능 설정이 없어도 등록, 티켓, inbox, 완료가 돈다', async () => {
  const w = await world();
  bare(w);
  const lead = await admin(w.e, 'token', { id: 'muse' }).then((r: any) => r.token as string);
  const dot = await admin(w.e, 'token', { id: 'dot' }).then((r: any) => r.token as string);
  const reg = await w.request('/api/agent/agents', lead, { id: 'newbie', transport: 'rest' });
  expect(reg.status).toBe(200);
  const task = await createHumanTask(w.e, { to: '@dot', title: '일', idempotencyKey: 'k' }, 'api');
  const inbox = await (await w.request('/api/agent/inbox', dot)).json<any>();
  expect(JSON.stringify(inbox)).toContain(String(task.id));
  expect((await w.request('/api/agent/claim', dot, { id: task.id })).status).toBe(200);
  const done = await w.request('/api/agent/complete', dot, { id: task.id, summary: '끝', detail: '자세히' });
  expect(done.status).toBe(200);
  expect(w.count('tickets', "status='done'")).toBe(1);
});

it('선택 기능 설정이 없으면 외부 연결은 거절되거나 건너뛰고 서버는 죽지 않는다', async () => {
  const w = await world();
  bare(w);
  // Access 설정이 없으면 사람 경로는 열리지 않는다.
  expect((await w.request('/api/human/results')).status).toBe(401);
  // Slack 창구가 꺼져 있으면(channels slack을 켜지 않음) 웹훅은 404로 거절된다.
  const hook = await w.request('/webhooks/slack', undefined, { type: 'url_verification', challenge: 'x' });
  expect(hook.status).toBe(404);
  // 메일 깨우기 설정이 없으면 아무것도 하지 않는다.
  await expect(deliverEmailWakes(w.e)).resolves.toBeUndefined();
  // 크론은 Slack과 메일이 꺼진 채로 끝까지 돈다.
  await expect(worker.scheduled({} as ScheduledController, w.e)).resolves.toBeUndefined();
});
