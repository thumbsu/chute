import { Fault, type Env } from './types';
export const stmt = (e: Env, sql: string, ...values: unknown[]) => e.DB.prepare(sql).bind(...values);
export const rows = async <T>(s: D1PreparedStatement) => (await s.all<T>()).results;
export async function atomic(e: Env, statements: D1PreparedStatement[]) {
  const claim = claims.get(e);
  if (!claim) {
    const results = await e.DB.batch(statements);
    if (results.some((r) => r.meta.changes > 0)) mutations.add(e);
    return results;
  }
  const [claimed, decision, ...results] = await e.DB.batch<{ outcome?: string }>([
    claim.statement,
    stmt(e, 'SELECT outcome FROM inbound_events WHERE claim_nonce=?', claim.nonce),
    ...statements,
  ]);
  if (!claimed.meta.changes || decision.results[0]?.outcome !== 'applied')
    throw new Fault(409, 'event_already_decided');
  if (results.some((r) => r.meta.changes > 0)) {
    mutations.add(e);
    mutations.add(claim.rootEnv);
  }
  return results;
}
export const changes = (result: D1Result) => result.meta.changes;
export const isD1QuotaError = (error: unknown) =>
  /D1.*(?:quota|daily.*limit|exceeded.*limit)/i.test(String(error));

const claims = new WeakMap<Env, { rootEnv: Env; statement: D1PreparedStatement; nonce: string }>();
export async function withClaim<T>(
  e: Env,
  claim: { statement: D1PreparedStatement; nonce: string },
  fn: (scope: Env) => Promise<T>,
) {
  const scope = { ...e };
  claims.set(scope, { ...claim, rootEnv: e });
  try {
    return await fn(scope);
  } finally {
    claims.delete(scope);
  }
}
export async function write(e: Env, s: D1PreparedStatement) {
  return (await atomic(e, [s]))[0];
}

const mutations = new WeakSet<Env>();
export const hasCommittedChanges = (e: Env) => mutations.has(e);

export function commandGuard(e: Env) {
  const claim = claims.get(e);
  if (!claim) return '1';
  // Only server-generated UUIDs enter this SQL literal.
  if (!/^[0-9a-f-]{36}$/.test(claim.nonce)) throw new Error('invalid internal nonce');
  return `EXISTS(SELECT 1 FROM inbound_events WHERE claim_nonce='${claim.nonce}' AND outcome='applied')`;
}
