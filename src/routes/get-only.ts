import { Fault, type Env, type AgentRow } from '../core/types';
import { invoke } from './rest';
export const privacy = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
};
export async function getOnly(req: Request, e: Env, a: AgentRow) {
  const url = new URL(req.url),
    op = url.pathname.split('/')[3];
  const result = (s: string, status = 200) => new Response(s, { status, headers: privacy });
  if (req.method === 'HEAD' || /prefetch/i.test(req.headers.get('Sec-Purpose') ?? ''))
    return new Response(null, { status: 204, headers: privacy });
  try {
    const p = Object.fromEntries(url.searchParams);
    p.id = p.t ?? p.id;
    p.summary = p.s ?? p.summary;
    if (req.url.length > 2000 || (p.summary?.length ?? 0) > 500) throw new Fault(414, 'too_long');
    p.idempotencyKey = p.idempotencyKey ?? p.key;
    // GET 전용 텍스트 응답은 since 커서를 쓰지 않는다: '0'이 "바뀐 것 없음"과 "일 없음"을 가르지 못한다.
    delete p.since;
    const data = await invoke(e, a, op === 'done' ? 'complete' : op, p);
    if ('paused' in data) return result('paused');
    if (op !== 'inbox') return result('ok');
    if (!('tickets' in data) || !Array.isArray(data.tickets)) return result('0');
    return result(data.tickets.map((t) => t.id + ' [' + t.trust + '] ' + t.title).join('\n'));
  } catch (err) {
    if (err instanceof Fault) return result(err.message, err.status);
    throw err;
  }
}
