import { randomToken, sha256Hex } from '../core/crypto';
import { rows, stmt, write, commandGuard } from '../core/db';
import { Fault, required, type Env, type Input } from '../core/types';

// 사람 전용 앱 토큰(human_app). 에이전트가 아니므로 agents 테이블에 넣지 않는다:
// 워커 목록·배정·리더 자격 어디에도 섞이지 않고, 허용 경로는 auth.ts가 따로 제한한다.
export async function addHumanToken(e: Env, p: Input) {
  const id = required(p.id, 'id');
  const label = String(p.label ?? id).trim();
  if (!/^[\w-]{1,64}$/.test(id) || ['human', 'system', 'leader'].includes(id) || !label)
    throw new Fault(400, 'invalid_human_token');
  const token = randomToken();
  const r = await write(
    e,
    stmt(
      e,
      `INSERT INTO human_tokens(id,label,scope,token_hash,created_at) SELECT ?,?,'human_app',?,? WHERE ${commandGuard(e)} ON CONFLICT(id) DO NOTHING`,
      id,
      label,
      await sha256Hex(token),
      Date.now(),
    ),
  );
  if (!r.meta.changes) throw new Fault(409, 'already_exists');
  return { id, scope: 'human_app', token };
}

export async function rotateHumanToken(e: Env, id: string) {
  const token = randomToken();
  const r = await write(
    e,
    stmt(
      e,
      `UPDATE human_tokens SET token_hash=? WHERE id=? AND enabled=1 AND ${commandGuard(e)}`,
      await sha256Hex(token),
      id,
    ),
  );
  if (!r.meta.changes) throw new Fault(404, 'inactive_human_token');
  return { id, scope: 'human_app', token };
}

export async function disableHumanToken(e: Env, id: string) {
  const r = await write(
    e,
    stmt(
      e,
      `UPDATE human_tokens SET enabled=0,revoked_at=? WHERE id=? AND enabled=1 AND ${commandGuard(e)}`,
      Date.now(),
      id,
    ),
  );
  if (!r.meta.changes) throw new Fault(404, 'inactive_human_token');
  return { id };
}

// 토큰 해시로 앱 주체 id를 찾는다. 0003 마이그레이션 전 DB에는 표가 없을 수 있는데,
// 그때도 에이전트 인증이 500으로 죽지 않게 '없는 토큰'으로 취급한다.
export async function findHumanAppToken(e: Env, tokenHash: string): Promise<string | null> {
  try {
    const row = await stmt(
      e,
      "SELECT id FROM human_tokens WHERE token_hash=? AND enabled=1 AND scope='human_app'",
      tokenHash,
    ).first<{ id: string }>();
    return row?.id ?? null;
  } catch (error) {
    if (String(error).includes('no such table')) return null;
    throw error;
  }
}

export const isHumanAppToken = async (e: Env, tokenHash: string) =>
  (await findHumanAppToken(e, tokenHash)) !== null;

// 관리자 목록 조회. 해시는 절대 내보내지 않는다.
export const listHumanTokens = (e: Env) =>
  rows(
    stmt(
      e,
      'SELECT id,label,scope,enabled,created_at,revoked_at FROM human_tokens ORDER BY created_at,id',
    ),
  );
