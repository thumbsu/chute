import { sha256Hex, verifyAccess } from '../core/crypto';
import { stmt } from '../core/db';
import { Fault, type AgentRow, type Env } from '../core/types';
import { discoveryPaths } from './oauth';
import { findHumanAppToken } from './human-tokens';
type Mode = 'public' | 'human' | 'human_app' | 'agent' | 'get' | 'guide' | 'channel';
const routes: ReadonlyArray<[string, RegExp, Mode]> = [
  ['GET', new RegExp('^(?:' + discoveryPaths.map((x) => x.replace(/\./g, '\\.')).join('|') + ')$'), 'public'],
  ['POST', /^\/oauth\/(register|token)$/, 'public'],
  ['GET POST', /^\/oauth\/authorize$/, 'human'],
  ['GET POST DELETE', /^\/mcp$/, 'agent'],
  ['GET', /^\/api\/agent\/(agents|inbox|(?:tickets|results)\/[\w-]+)$/, 'agent'],
  [
    'POST',
    /^\/api\/agent\/(dispatch|tickets|agents|ack|claim|complete|fail|report|reply_to_ticket|tickets\/[\w-]+\/cancel)$/,
    'agent',
  ],
  ['PUT', /^\/api\/agent\/agents\/[\w-]+\/policy$/, 'agent'],
  ['PATCH', /^\/api\/agent\/agents\/[\w-]+$/, 'agent'],
  ['GET HEAD', /^\/g\/[\w-]+\/(inbox|done|fail|report)$/, 'get'],
  ['GET', /^\/guide\/[\w-]+$/, 'guide'],
  // 사람 경로는 Access 전용이다. 앱 토큰은 아래 앱 경로만 연다:
  // Access는 호스트+경로 단위라, 같은 경로를 열면 CLI(서비스 토큰)가 함께 깨진다.
  ['GET', /^\/api\/human\/(tickets|results|work|threads\/[\w-]+)$/, 'human'],
  ['POST', /^\/api\/human\/(tickets|messages|tickets\/[\w-]+\/(cancel|close|reply))$/, 'human'],
  ['GET', /^\/api\/app\/(results|work|threads\/[\w-]+)$/, 'human_app'],
  ['POST', /^\/api\/app\/(tickets|messages|tickets\/[\w-]+\/reply)$/, 'human_app'],
  ['GET POST', /^\/api\/admin\/agents$/, 'human'],
  [
    'PUT',
    /^\/api\/admin\/(agents\/[\w-]+(?:\/(?:eligibility|policy))?|leader|pause|resume|policy\/(?:ttl|child-deadline|quiet-hours)|channels)$/,
    'human',
  ],
  ['PATCH', /^\/api\/admin\/agents\/[\w-]+$/, 'human'],
  ['POST', /^\/api\/admin\/agents\/[\w-]+\/(disable|token)$/, 'human'],
  ['GET POST', /^\/api\/admin\/human-tokens$/, 'human'],
  ['POST', /^\/api\/admin\/human-tokens\/[\w-]+\/(disable|token)$/, 'human'],
  ['POST', /^\/webhooks\/slack$/, 'channel'],
];
export async function authenticate(req: Request, e: Env) {
  const url = new URL(req.url);
  const path = url.pathname;
  const mode = routes.find(([m, r]) => m.split(' ').includes(req.method) && r.test(path))?.[2];
  if (!mode) throw new Fault(404, 'not_found');
  if (mode === 'public' || mode === 'channel') return { mode };
  const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (mode === 'human_app') {
    // 앱 경로는 Bearer 전용이다. Access 로그인은 여기서 받지 않는다.
    if (!bearer) throw new Fault(401, 'unauthorized');
    const appTokenId = await findHumanAppToken(e, await sha256Hex(bearer));
    if (!appTokenId) throw new Fault(401, 'unauthorized');
    return { mode: 'human_app' as const, appTokenId };
  }
  if (mode === 'human' || mode === 'guide') {
    if (await verifyAccess(req, e)) return { mode: 'human' as const };
    if (mode === 'human') {
      // human_app 토큰으로 사람·관리자·OAuth 경로를 찌르면 인증 실패가 아니라 권한 없음이다.
      if (bearer && (await findHumanAppToken(e, await sha256Hex(bearer))))
        throw new Fault(403, 'forbidden');
      throw new Fault(401, 'unauthorized');
    }
  }
  const token = mode === 'get' ? path.split('/')[2] : bearer;
  if (!token) throw new Fault(401, 'unauthorized');
  const hash = await sha256Hex(token);
  const now = Date.now();
  const row = await stmt(
    e,
    `SELECT a.id,a.display_name,a.transport,a.role,a.scope,a.enabled,a.leader_eligible,a.policy,a.capabilities,
    CASE WHEN a.token_hash=? THEN NULL ELSE (SELECT o.resource FROM oauth_tokens o WHERE o.token_hash=? AND o.agent_id=a.id AND o.revoked_at IS NULL AND o.expires_at>? LIMIT 1) END AS oauth_resource FROM agents a
    WHERE a.enabled=1 AND (a.token_hash=? OR EXISTS(SELECT 1 FROM oauth_tokens o WHERE o.token_hash=? AND o.agent_id=a.id AND o.revoked_at IS NULL AND o.expires_at>?))`,
    hash,
    hash,
    now,
    hash,
    hash,
    now,
  ).first<AgentRow & { oauth_resource: string | null }>();
  if (!row) {
    // 에이전트를 먼저 본다. 일치하는 에이전트가 없을 때만 앱 토큰인지 가려 403/401을 정한다.
    // 유효한 에이전트 요청은 human_tokens를 읽지 않는다.
    if (await findHumanAppToken(e, hash)) throw new Fault(403, 'forbidden');
    throw new Fault(401, 'unauthorized');
  }
  const { oauth_resource, ...agent } = row;
  if (oauth_resource !== null && (path !== '/mcp' || oauth_resource !== url.origin + '/mcp'))
    throw new Fault(403, 'forbidden');
  if (mode === 'guide' ? path.split('/')[2] !== agent.id : (mode === 'get') !== (agent.scope === 'get_only'))
    throw new Fault(403, 'forbidden');
  return { mode, agent };
}
export function authorize(a: AgentRow, op: string) {
  if (
    ['list_agents', 'register_agent', 'set_agent_policy', 'update_agent', 'dispatch', 'send_ticket', 'cancel', 'ack', 'subscribe', 'unsubscribe'].includes(op) &&
    a.role !== 'leader'
  )
    throw new Fault(403, 'forbidden');
}
export function isReadOperation(op: string) {
  return ['inbox', 'get_ticket', 'get_result', 'list_agents'].includes(op);
}
export async function isPaused(e: Env) {
  const pause = await stmt(e, "SELECT value FROM settings WHERE key='global_pause'").first<string>('value');
  return pause === '1';
}
export async function gate(e: Env, _a: AgentRow, _op: string) {
  return !(await isPaused(e));
}
