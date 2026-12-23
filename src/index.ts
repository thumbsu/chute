import { deliverEmailWakes } from './domain/email-wakes';
import { Fault, type Env } from './core/types';
import { deliverWakes } from './domain/wakes';
import { deliverChannels } from './domain/channels';
import { hasCommittedChanges, isD1QuotaError } from './core/db';
import { authenticate } from './domain/auth';
import { oauth } from './domain/oauth';
import { cron } from './domain/cron';
import { forgetBindings, quotaAlert } from './domain/channels';
import { inbound } from './domain/inbound';
import { slack } from './adapters/human/slack';
import { human } from './routes/human';
import { mcp } from './routes/mcp';
import { rest } from './routes/rest';
import { getOnly, privacy } from './routes/get-only';
import { CONTRACT_HEADER, CONTRACT_VERSION, SERVER_VERSION_HEADER, serverVersion } from './core/contract';
const channels = (e: Env) => [slack(e, (ids) => forgetBindings(e, 'slack', ids))];
// 나가는 모든 응답에 계약 버전(C3)과 서버 배포 버전(V1)을 붙인다. 헤더가 불변인 응답(redirect 등)은 복제해서 붙인다.
function withContract(res: Response, e: Env) {
  const out = new Response(res.body, res);
  out.headers.set(CONTRACT_HEADER, String(CONTRACT_VERSION));
  out.headers.set(SERVER_VERSION_HEADER, serverVersion(e));
  return out;
}
const app = {
  async handle(req: Request, bindings: Env, ctx?: ExecutionContext) {
    const e = { ...bindings };
    const path = new URL(req.url).pathname;
    try {
      const { mode, agent, appTokenId } = await authenticate(req, e);
      if (mode === 'public' || path === '/oauth/authorize') return await oauth(req, e);
      if (mode === 'human' || mode === 'guide' || mode === 'human_app')
        return await human(req, e, appTokenId);
      if (mode === 'channel') return await inbound(req, e, channels(e)[0]);
      if (!agent) throw new Fault(401, 'unauthorized');
      if (mode === 'get') return await getOnly(req, e, agent);
      return await (path === '/mcp' ? mcp : rest)(req, e, agent);
    } catch (error) {
      if (isD1QuotaError(error)) await quotaAlert(e, channels(e));
      const status = error instanceof Fault ? error.status : error instanceof SyntaxError ? 400 : 500;
      const headers = new Headers(path.startsWith('/g/') ? privacy : { 'Cache-Control': 'no-store' });
      if (status === 401 && path === '/mcp')
        headers.set(
          'WWW-Authenticate',
          'Bearer resource_metadata="' +
            new URL(req.url).origin +
            '/.well-known/oauth-protected-resource/mcp"',
        );
      return Response.json(
        error instanceof Fault
          ? error.payload()
          : { error: status === 400 ? 'invalid_body' : 'internal_error' },
        { status, headers },
      );
    } finally {
      if (ctx && hasCommittedChanges(e) && !path.startsWith('/oauth/')) {
        ctx.waitUntil(
          (async () => {
            try {
              await deliverWakes(e);
              await deliverChannels(e, channels(e));
              await deliverEmailWakes(e);
            } catch (err) {
              if (isD1QuotaError(err)) await quotaAlert(e, channels(e));
              else throw err;
            }
          })(),
        );
      }
    }
  },
  async scheduled(_event: ScheduledController, e: Env) {
    try {
      await cron(e, channels(e));
    } catch (error) {
      if (isD1QuotaError(error)) await quotaAlert(e, channels(e));
      throw error;
    }
  },
};
export default {
  async fetch(req: Request, bindings: Env, ctx?: ExecutionContext) {
    return withContract(await app.handle(req, bindings, ctx), bindings);
  },
  scheduled: app.scheduled,
};
