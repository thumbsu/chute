/// <reference types="node" />
// 설치 점검: 읽기 전용이고 아무것도 고치지 않는다. `npm run doctor`.
// 판정은 doctor-checks.ts(순수), 이 파일은 실행기와 프린터다.
// wrangler와 fetch는 주입받고, 그 원문(stdout, 본문, 오류 메시지)은 판정 함수로만 가며 프린터에는 Check 배열만 넘긴다(P6).
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { buildCliRequest } from './chute.ts';
import { applyMigrations, migrationFiles } from './migrations.ts';
import {
  COLUMNS_SQL,
  OBJECTS_SQL,
  OPEN_PATHS,
  BINDING_CHECKS,
  PROTECTED_PATHS,
  baseUrl,
  check,
  checkCliAuth,
  checkDeployment,
  checkMigrations,
  checkOpen,
  checkPlaceholders,
  checkProtected,
  checkSecrets,
  databaseTarget,
  findPlaceholders,
  parseConfig,
  schemaSignature,
  stripJsonc,
  type Check,
  type Config,
  type Expected,
  type Probe,
} from './doctor-checks.ts';

export type Exec = (args: string[]) => Promise<{ code: number; stdout: string }>;
export type Fetch = (request: Request) => Promise<Response>;
export interface Deps {
  cwd: string;
  env: Record<string, string | undefined>;
  exec: Exec;
  fetch: Fetch;
}

const HTTP_TIMEOUT_MS = 10_000;
const WRANGLER_TIMEOUT_MS = 30_000;

// wrangler는 npx로 이 저장소의 것을 쓴다. stderr는 버리고 stdout과 종료 코드만 돌려준다. 실패해도 던지지 않는다.
export const wranglerExec = (cwd: string): Exec => (args) =>
  new Promise((resolve) => {
    execFile('npx', ['--no-install', 'wrangler', ...args], { cwd, timeout: WRANGLER_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? '') });
    });
  });

// wrangler가 JSON 앞에 안내 줄을 붙여도 JSON이 시작하는 줄부터 읽는다.
export function extractJson(stdout: string): unknown {
  const lines = stdout.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*[[{]/.test(lines[i])) continue;
    try {
      return JSON.parse(lines.slice(i).join('\n'));
    } catch {
      /* 다음 후보 줄 */
    }
  }
  return null;
}

// d1 execute --json의 결과는 [{results: [...], success, meta}]다.
function rowsOf(stdout: string): Array<Record<string, unknown>> | null {
  const json = extractJson(stdout);
  const first = Array.isArray(json) ? json[0] : json;
  const results = first && typeof first === 'object' ? (first as { results?: unknown }).results : null;
  return Array.isArray(results) ? (results as Array<Record<string, unknown>>) : null;
}

function localExpected(dir: string): Expected[] {
  const db = new DatabaseSync(':memory:');
  const out: Expected[] = [];
  applyMigrations(db, dir, (file) =>
    out.push({
      file,
      signature: schemaSignature(
        db.prepare(OBJECTS_SQL).all() as Array<Record<string, unknown>>,
        db.prepare(COLUMNS_SQL).all() as Array<Record<string, unknown>>,
      ),
    }),
  );
  db.close();
  return out;
}

async function probe(fetch: Fetch, url: string | URL, init: RequestInit = {}): Promise<Probe | null> {
  try {
    return toProbe(await fetch(new Request(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })));
  } catch {
    return null;
  }
}
const toProbe = (res: Response): Probe => ({
  status: res.status,
  location: res.headers.get('location'),
  contract: res.headers.get('chute-contract'),
  serverVersion: res.headers.get('chute-server-version'),
});

// 점검 호출을 감싸는 실행기 한 곳(D-a). 점검 하나가 던지면(설정 모양이 틀림, 읽기 실패, 로컬 SQL 실패 등)
// 그 점검만 fail로 남기고 나머지와 요약은 계속한다. 원문 메시지는 비밀이 섞일 수 있어 오류 종류 이름만 쓴다(P6).
export async function guard(id: string, run: () => Check | Check[] | Promise<Check | Check[]>): Promise<Check[]> {
  try {
    const result = await run();
    return Array.isArray(result) ? result : [result];
  } catch (error) {
    const kind = error instanceof Error ? error.name : 'Error';
    return [check(id, 'fail', '점검 중 예기치 않은 오류가 나서 이 점검을 마치지 못함 (' + kind + ')', '이 점검의 대상 파일과 설정이 예시와 같은 모양인지 본다.')];
  }
}

export async function runDoctor({ cwd, env, exec, fetch }: Deps): Promise<Check[]> {
  const out: Check[] = [];
  const run = async (id: string, fn: () => Check | Check[] | Promise<Check | Check[]>) => {
    out.push(...(await guard(id, fn)));
  };
  const skipRemote = (reason: string) => [check('migrations.remote', 'skip', reason), check('secrets', 'skip', reason)];

  // 설정 파일
  const configPath = join(cwd, 'wrangler.jsonc');
  let config: Config | null = null;
  let stripped = '';
  let placeholders: string[] = [];
  if (!existsSync(configPath)) {
    out.push(check('config.file', 'fail', 'wrangler.jsonc가 없음', 'cp wrangler.example.jsonc wrangler.jsonc 뒤 <...> 자리를 채운다 (docs/SETUP.md 1단계).'));
  } else {
    await run('config.file', () => {
      stripped = stripJsonc(readFileSync(configPath, 'utf8'));
      config = parseConfig(stripped);
      return config
        ? check('config.file', 'ok', 'wrangler.jsonc 있음')
        : check('config.file', 'fail', 'wrangler.jsonc를 읽을 수 없음 (JSON 문법 오류)', 'wrangler.example.jsonc와 비교해 쉼표와 따옴표를 고친다.');
    });
    const parsed = config as Config | null;
    if (parsed) {
      await run('config.placeholder', () => {
        placeholders = findPlaceholders(stripped);
        return checkPlaceholders(placeholders);
      });
      for (const [id, fn] of BINDING_CHECKS) await run(id, () => fn(parsed));
    }
  }

  // 원격(wrangler) 점검
  const parsed = config as Config | null;
  let db: string | null = null;
  await run('config.d1', () => {
    db = parsed ? databaseTarget(parsed) : null;
    return [];
  });
  const dbName: string | null = db;
  if (!parsed || !dbName) out.push(...skipRemote('유효한 wrangler.jsonc와 D1 바인딩이 있어야 점검할 수 있음'));
  else if (placeholders.length) out.push(...skipRemote('자리표시가 남아 있어 건너뜀'));
  else {
    let loggedIn = false;
    await run('wrangler.login', async () => {
      const who = await exec(['whoami', '--json']);
      loggedIn = who.code === 0 && (extractJson(who.stdout) as { loggedIn?: unknown } | null)?.loggedIn !== false;
      return loggedIn
        ? check('wrangler.login', 'ok', 'wrangler 로그인됨')
        : check('wrangler.login', 'warn', 'wrangler 로그인을 확인하지 못해 원격 점검을 건너뜀', 'npx wrangler login');
    });
    if (!loggedIn) out.push(...skipRemote('wrangler 로그인이 필요함'));
    else {
      await run('migrations.remote', async () => {
        const dir = join(cwd, 'migrations');
        if (!existsSync(dir) || !migrationFiles(dir).length) return check('migrations.remote', 'skip', 'migrations/가 없음', '저장소 루트에서 실행한다.');
        const objects = rowsOf((await exec(['d1', 'execute', dbName, '--remote', '--json', '--command', OBJECTS_SQL])).stdout);
        const columns = objects && rowsOf((await exec(['d1', 'execute', dbName, '--remote', '--json', '--command', COLUMNS_SQL])).stdout);
        return objects && columns
          ? checkMigrations(localExpected(dir), schemaSignature(objects, columns), dbName)
          : check('migrations.remote', 'skip', '원격 D1을 읽지 못함', 'DB 이름과 계정 권한을 확인한다: npx wrangler d1 list');
      });
      await run('secrets', async () => {
        const secrets = extractJson((await exec(['secret', 'list'])).stdout);
        return Array.isArray(secrets)
          ? checkSecrets(secrets.map((s) => (s as { name?: unknown })?.name).filter((n): n is string => typeof n === 'string'))
          : check('secrets', 'skip', '비밀값 목록을 읽지 못함 (Worker를 아직 배포하지 않았을 수 있음)', 'npx wrangler deploy 뒤 다시 실행한다.');
      });
    }
  }

  // 배포 응답과 Access
  let base: string | null = null;
  await run('deploy.url', () => {
    base = baseUrl(parsed, env.CHUTE_URL);
    return [];
  });
  const origin: string | null = base;
  if (!origin) {
    out.push(check('deploy.url', 'skip', '배포 주소를 정하지 못함', 'wrangler.jsonc의 routes를 채우거나 CHUTE_URL=https://<도메인>을 정한다.'));
    return out;
  }
  await run('deploy', async () => checkDeployment(await probe(fetch, new URL('/.well-known/oauth-protected-resource', origin)), origin));
  for (const path of PROTECTED_PATHS) await run('access.protected ' + path, async () => checkProtected(path, await probe(fetch, new URL(path, origin)), origin));
  for (const [method, path] of OPEN_PATHS)
    await run('access.open ' + method + ' ' + path, async () =>
      checkOpen(method, path, await probe(fetch, new URL(path, origin), method === 'POST' ? { method, body: '{}', headers: { 'Content-Type': 'application/json' } } : { method }), origin),
    );

  // CLI 서비스 토큰: buildCliRequest 그대로 쓴다. 사람 터미널에서 돌릴 때만 환경 변수가 있다.
  await run('cli.auth', async () => {
    if (!env.CF_ACCESS_CLIENT_ID || !env.CF_ACCESS_CLIENT_SECRET)
      return check('cli.auth', 'skip', 'CF_ACCESS_CLIENT_ID/SECRET이 없어 서비스 토큰 점검을 건너뜀', '이 점검은 사람이 자기 터미널에서 두 환경 변수를 정하고 npm run doctor를 실행할 때만 돌아간다 (docs/SETUP.md 6단계).');
    let result: Probe | null = null;
    let agents: unknown = null;
    try {
      const request = new Request(buildCliRequest(['agents'], { ...env, CHUTE_URL: origin }), { redirect: 'manual', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      const res = await fetch(request);
      result = toProbe(res);
      if (res.status === 200) agents = await res.json().catch(() => null);
    } catch {
      result = null;
    }
    return checkCliAuth(result, agents, origin);
  });
  return out;
}

// ---- 프린터: Check의 네 칸만 찍는다 ----

const TAG: Record<Check['status'], string> = { ok: '[ ok ]', warn: '[warn]', fail: '[FAIL]', skip: '[skip]' };
export function formatReport(checks: Check[]): string {
  const lines = ['chute doctor (읽기 전용: 아무것도 고치지 않음)', ''];
  for (const c of checks) {
    lines.push(`${TAG[c.status]} ${c.id}: ${c.message}`);
    if (c.fix && c.status !== 'ok') lines.push('       -> ' + c.fix);
  }
  const n = (s: Check['status']) => checks.filter((c) => c.status === s).length;
  lines.push('', `요약: ok ${n('ok')}, warn ${n('warn')}, fail ${n('fail')}, skip ${n('skip')}`);
  return lines.join('\n');
}
export const exitCode = (checks: Check[]) => (checks.some((c) => c.status === 'fail') ? 1 : 0);

if (import.meta.main) {
  const checks = await runDoctor({ cwd: process.cwd(), env: process.env, exec: wranglerExec(process.cwd()), fetch: (r) => fetch(r) });
  console.log(formatReport(checks));
  process.exitCode = exitCode(checks);
}
