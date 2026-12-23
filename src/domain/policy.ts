import { stmt } from '../core/db';
import { Fault, type AgentRow, type Env } from '../core/types';

const usageSql =
  '(SELECT count(*) FROM tickets WHERE from_id=? AND created_at>?) + (SELECT count(*) FROM results WHERE author_id=? AND created_at>?)';
const usageArgs = (id: string, now: number) => [id, now - 3600000, id, now - 3600000];

export function maxPerHour(policyJson: string): number | null {
  try {
    const limit = JSON.parse(policyJson)?.max_per_hour;
    return Number.isInteger(limit) && limit > 0 ? limit : null;
  } catch {
    return null;
  }
}

export function hourlyQuotaGuard(agent: AgentRow, delta: number, now: number) {
  const limit = maxPerHour(agent.policy);
  return limit === null
    ? ({ limited: false, limit, sql: '1', args: [] } as const)
    : ({
        limited: true,
        limit,
        sql: `(${usageSql} + ? <= ?)`,
        args: [...usageArgs(agent.id, now), delta, limit],
      } as const);
}

export async function hourlyUsage(e: Env, agentId: string, now: number) {
  return (await stmt(e, `SELECT ${usageSql} AS n`, ...usageArgs(agentId, now)).first<number>('n')) ?? 0;
}

export async function checkHourlyQuota(e: Env, agent: AgentRow, delta: number, now: number) {
  const limit = maxPerHour(agent.policy);
  if (limit !== null && (await hourlyUsage(e, agent.id, now)) + delta > limit)
    throw new Fault(429, 'rate_limit');
}

export function activeHours(hours: unknown, now: number) {
  if (typeof hours !== 'string' || !hours) return true;
  const [start, end] = hours.split('-').map(Number),
    hour = new Date(now + 9 * 3600000).getUTCHours();
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

export type Clock = number | (() => number);
export const readClock = (clock: Clock) => typeof clock === 'function' ? clock() : clock;
export const notPaused = "COALESCE((SELECT value FROM settings WHERE key='global_pause'),'0')!='1'";
