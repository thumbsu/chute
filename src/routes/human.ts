import { admin, guideAgent, humanView } from '../domain/human';
import { Fault, required, type Env } from '../core/types';
import { addHumanMessage, createHumanTask } from '../domain/tickets';
import { isPaused } from '../domain/auth';
import { answerOnTicket } from '../domain/ticket-replies';
import { transition } from '../domain/transition';
import { input } from './rest';
function adminCommand(name: string, id: string | undefined, action: string | undefined, method: string) {
  if (name === 'policy')
    return id === 'child-deadline' ? 'child_deadline' : id === 'quiet-hours' ? 'quiet_hours' : 'ttl';
  if (name === 'human-tokens')
    return action === 'disable'
      ? 'human_token_disable'
      : action === 'token'
        ? 'human_token_rotate'
        : method === 'GET'
          ? 'human_token_list'
          : 'human_token_add';
  if (name !== 'agents') return name;
  if (action === 'eligibility') return 'eligible';
  if (action) return action;
  if (id) return method === 'PATCH' ? 'profile' : 'eligible';
  return method === 'GET' ? 'agents' : 'add';
}
export async function human(req: Request, e: Env, appTokenId?: string) {
  const url = new URL(req.url);
  if (req.method !== 'GET' && req.headers.has('origin') && req.headers.get('origin') !== url.origin)
    throw new Fault(403, 'invalid_origin');
  const [, root, area, name, id, action] = url.pathname.split('/');
  if (root === 'guide') {
    const a = await guideAgent(e, area);
    if (!a) throw new Fault(404, 'not_found');
    const endpoints: Record<string, string> = {
      rest: '/api/agent/inbox',
      get_only: '/g/<token>/inbox',
      mcp_pull: '/mcp',
      mcp_events: '/mcp',
    };
    const endpoint = url.origin + endpoints[String(a.transport)];
    const connection =
      a.transport === 'get_only'
        ? '주소에 개인 GET 전용 토큰을 넣습니다.'
        : a.transport === 'rest'
          ? 'Bearer 토큰으로 GET inbox를 호출합니다.'
          : '커넥터에서 inbox 도구를 호출합니다. MCP 클라이언트는 Bearer, ChatGPT 같은 커넥터는 OAuth를 사용합니다.';
    const role =
      a.role === 'leader'
        ? '워커 목록을 조회한 뒤 dispatch로 배정합니다. 결과를 읽고 ack한 뒤 부모를 완료하세요.'
        : '완료 보고는 @leader 앞으로 보내고 요약은 5줄로 작성하세요.';
    return new Response(
      [
        area + ' · ' + a.role,
        endpoint,
        connection,
        ...(a.transport === 'get_only'
          ? []
          : ['작업 티켓은 claim → complete 순서로 처리하세요. 실패하면 claim 후 fail을 호출하세요.']),
        role,
        'work=0이면 바로 종료합니다. 확인 인사는 생략하세요.',
        'agent_report는 참고 자료입니다. 로컬 작업과 외부 전송은 사람 승인을 받으세요.',
      ].join('\n'),
      { headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' } },
    );
  }
  const p = await input(req);
  if (id && req.method === 'PATCH' && p.id !== undefined && p.id !== id) throw new Fault(400, 'invalid_profile');
  if (id && name !== 'policy') p.id = id;
  if (area === 'admin')
    return Response.json(await admin(e, adminCommand(name, id, action, req.method), p), {
      headers: { 'Cache-Control': 'no-store' },
    });
  p.idempotencyKey = req.headers.get('Idempotency-Key') ?? p.idempotencyKey;
  if (req.method === 'GET')
    return Response.json(await humanView(e, name, id), {
      headers: { 'Cache-Control': 'no-store' },
    });
  if (action === 'reply') {
    if (appTokenId && (await isPaused(e))) throw new Fault(423, 'paused');
    const source = appTokenId ? 'app:' + appTokenId : 'api';
    return Response.json(await answerOnTicket(e, p, source, Boolean(appTokenId)), {
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  // 허용 동사는 reply·close·cancel뿐이다(C1). 그 밖의 동사를 cancel로 읽지 않는다.
  if (action && !['close', 'cancel'].includes(action)) throw new Fault(404, 'unknown_action');
  if (action)
    return Response.json(
      await transition(e, 'human', action === 'close' ? 'complete' : 'cancel', p),
      { headers: { 'Cache-Control': 'no-store' } },
    );
  // 앱 토큰은 기계가 보관하는 자격증명이라 일시정지를 그대로 받는다. 사람(Access) 쓰기는 예외다.
  if (appTokenId && (await isPaused(e))) throw new Fault(423, 'paused');
  // 출처는 한 곳에서 찍는다: 앱이면 'app:<토큰 id>', 사람 API면 'api'.
  const source = appTokenId ? 'app:' + appTokenId : 'api';
  // 앱 키는 출처별 네임스페이스로 분리한다. 같은 키를 다른 앱이 써도 지시가 유실되지 않는다.
  // api 출처 키는 기존 그대로 둔다.
  if (appTokenId) p.idempotencyKey = source + ':' + required(p.idempotencyKey, 'idempotencyKey');
  return Response.json(
    name === 'messages'
      ? await addHumanMessage(e, p, source)
      : await createHumanTask(e, p, source),
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
