// doctor의 순수 판정 함수. 입출력, 네트워크, wrangler 실행을 하지 않는다(실행기는 doctor.ts).
// 점검 결과의 message와 fix는 여기서 고정 문구와 비밀이 아닌 이름(파일, 비밀값 이름, 경로, DB 이름)으로만 만든다(P6).
// 값이나 wrangler 원문은 이 파일의 어떤 함수에도 들어오지 않는다.
import { CONTRACT_VERSION } from '../core/contract.ts';

export type Status = 'ok' | 'fail' | 'warn' | 'skip';
export interface Check {
  id: string;
  status: Status;
  message: string;
  fix: string;
}
export const check = (id: string, status: Status, message: string, fix = ''): Check => ({ id, status, message, fix });

// ---- 설정 파일 ----

// JSONC에서 주석과 끝 쉼표를 걷어 낸다. 문자열 안의 `//`, `/*`, `,}`는 건드리지 않는다.
export function stripJsonc(text: string): string {
  let noComments = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      noComments += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      noComments += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
      noComments += ' ';
    } else noComments += c;
  }
  let out = '';
  for (let i = 0; i < noComments.length; i++) {
    const c = noComments[i];
    if (c === '"') {
      let j = i + 1;
      while (j < noComments.length && noComments[j] !== '"') j += noComments[j] === '\\' ? 2 : 1;
      out += noComments.slice(i, j + 1);
      i = j;
    } else if (c === ',' && /^\s*[}\]]/.test(noComments.slice(i + 1))) continue;
    else out += c;
  }
  return out;
}

export const findPlaceholders = (stripped: string) => [...new Set(stripped.match(/<your-[^<>"\s]*>/g) ?? [])];

export interface Config {
  name?: string;
  routes?: Array<string | { pattern?: string }>;
  d1_databases?: Array<{ binding?: string; database_name?: string }>;
  version_metadata?: { binding?: string };
  triggers?: { crons?: string[] };
  assets?: { directory?: string };
  vars?: Record<string, unknown>;
  send_email?: Array<{ name?: string }>;
}

export function parseConfig(stripped: string): Config | null {
  try {
    const value = JSON.parse(stripped);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function checkPlaceholders(placeholders: string[]): Check {
  return placeholders.length
    ? check(
        'config.placeholder',
        'fail',
        '자리표시가 ' + placeholders.length + '개 남아 있음: ' + placeholders.join(', '),
        'wrangler.jsonc의 <...> 자리를 자기 값으로 바꾼다 (docs/SETUP.md 1~2단계).',
      )
    : check('config.placeholder', 'ok', '자리표시가 남아 있지 않음');
}

const dbBinding = (config: Config) => (Array.isArray(config.d1_databases) ? config.d1_databases.find((d) => d?.binding === 'DB') : undefined);
// 원격 점검과 안내 명령은 DB 이름 대신 바인딩 이름을 쓴다. wrangler d1 execute는 이름이나 바인딩 이름을 받고, database_name이 없는 설정도 database_id로 찾는다.
export const databaseTarget = (config: Config) => (dbBinding(config) ? 'DB' : null);

// 설정 점검은 하나씩 따로 둔다(D-a): 실행기(doctor.ts의 guard)가 점검 단위로 감싸므로 설정 모양이 틀려 하나가 던져도 나머지는 남는다.
export const BINDING_CHECKS: Array<[id: string, run: (config: Config) => Check]> = [
  [
    'config.d1',
    (config) =>
      dbBinding(config)
        ? check('config.d1', 'ok', 'D1 바인딩 DB 있음')
        : check('config.d1', 'fail', 'd1_databases에 binding이 DB인 항목이 없음', 'wrangler.example.jsonc의 d1_databases 항목을 따라 더한다.'),
  ],
  [
    'config.version',
    (config) =>
      config.version_metadata
        ? check('config.version', 'ok', 'version_metadata 있음')
        : check(
            'config.version',
            'warn',
            'version_metadata가 없어 Chute-Server-Version이 dev로 나옴',
            '"version_metadata": { "binding": "CF_VERSION_METADATA" }를 더한다.',
          ),
  ],
  [
    'config.cron',
    (config) => {
      const crons = config.triggers?.crons;
      return Array.isArray(crons) && crons.length
        ? check('config.cron', 'ok', '정기 실행(triggers.crons) 있음')
        : check('config.cron', 'fail', 'triggers.crons가 없어 만료와 재시도가 돌지 않음', '"triggers": { "crons": ["*/1 * * * *"] }를 더한다.');
    },
  ],
  [
    'config.email-wake',
    (config) => {
      const binding = Array.isArray(config.send_email) && config.send_email.some((b) => b?.name === 'WAKE_EMAIL');
      const from = typeof config.vars?.WAKE_EMAIL_FROM === 'string' && config.vars.WAKE_EMAIL_FROM.length > 0;
      if (!binding && !from) return check('config.email-wake', 'ok', '메일 깨우기를 쓰지 않음');
      return binding && from
        ? check('config.email-wake', 'ok', '메일 깨우기 설정 있음 (WAKE_EMAIL 바인딩과 WAKE_EMAIL_FROM)')
        : check(
            'config.email-wake',
            'warn',
            '메일 깨우기 설정이 반쪽이라 email_wake를 켜도 조용히 메일이 가지 않음: ' + [!binding && 'send_email WAKE_EMAIL 바인딩', !from && 'vars.WAKE_EMAIL_FROM'].filter(Boolean).join(', ') + ' 없음',
            'docs/SETUP.md 메일 깨우기 절대로 둘 다 넣고 다시 배포한다.',
          );
    },
  ],
  [
    'config.assets',
    (config) =>
      config.assets?.directory
        ? check('config.assets', 'ok', '예시 화면(assets.directory) 켜짐')
        : check('config.assets', 'warn', 'assets.directory가 없어 예시 화면(/app/)이 꺼져 있음', '화면을 쓰려면 "assets": { "directory": "./public" }를 더한다.'),
  ],
];
export const checkBindings = (config: Config): Check[] => BINDING_CHECKS.map(([, run]) => run(config));

// 배포 주소: CHUTE_URL이 있으면 그것, 없으면 wrangler.jsonc의 첫 route. 정하지 못하면 null.
export function baseUrl(config: Config | null, chuteUrl: string | undefined): string | null {
  const raw = chuteUrl?.trim() || (() => {
    const first = config?.routes?.[0];
    const pattern = typeof first === 'string' ? first : first?.pattern;
    if (!pattern || pattern.includes('*') || pattern.includes('<')) return '';
    return 'https://' + pattern.split('/')[0];
  })();
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

// ---- 마이그레이션 ----

// 로컬 기대 스키마와 원격이 같은 SQL을 읽어 같은 모양의 행을 만든다. 내부 테이블(sqlite_*, _cf_*, d1_migrations)은 뺀다.
const userObject = (col: string) => `substr(${col},1,7) <> 'sqlite_' AND substr(${col},1,4) <> '_cf_' AND ${col} <> 'd1_migrations'`;
export const OBJECTS_SQL = `SELECT type, name FROM sqlite_master WHERE ${userObject('name')} ORDER BY type, name`;
export const COLUMNS_SQL = `SELECT m.name AS tbl, p.cid AS cid, p.name AS col, p.type AS type, p."notnull" AS nn, p.pk AS pk FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' AND ${userObject('m.name')} ORDER BY m.name, p.cid`;

type Row = Record<string, unknown>;
// 열 순서(cid)는 서명에 넣지 않는다. ALTER TABLE ADD COLUMN을 다른 순서로 적용한 DB도 같은 스키마로 본다.
export function schemaSignature(objects: Row[], columns: Row[]): string {
  return [
    ...objects.map((o) => `object:${o.type}:${o.name}`),
    ...columns.map((c) => `column:${c.tbl}:${c.col}:${String(c.type).toUpperCase()}:${Number(c.nn)}:${Number(c.pk)}`),
  ]
    .sort()
    .join('\n');
}

export interface Expected {
  file: string;
  signature: string;
}

// 원격 스키마가 일치하는 가장 긴 앞부분을 찾고, 그 다음 파일부터 빠졌다고 알린다.
// 스키마를 바꾸지 않는 마이그레이션(예: 0002, 0003)은 앞뒤 단계와 같은 서명을 가지므로 가장 긴 일치를 쓴다.
export function checkMigrations(expected: Expected[], remote: string, db: string): Check {
  if (!expected.length) return check('migrations.remote', 'skip', 'migrations/에 .sql 파일이 없음', 'migrations/ 폴더가 있는 저장소 루트에서 실행한다.');
  let matched = -1;
  expected.forEach((e, i) => {
    if (e.signature === remote) matched = i;
  });
  // chute 표가 하나도 없는 DB(비었거나 다른 표만 있음): 처음부터 빠진 것이다.
  const known = new Set(expected.flatMap((e) => e.signature.split('\n').filter((l) => l.startsWith('object:'))));
  const chuteObjects = remote.split('\n').filter((l) => known.has(l));
  if (matched < 0 && chuteObjects.length === 0) {
    const all = expected.map((e) => e.file);
    return check(
      'migrations.remote',
      'fail',
      (remote === '' ? '원격 DB가 비어 있음. ' : '원격 DB에 chute 표가 하나도 없음. ') + all[0] + '부터 빠짐 (빠진 파일 ' + all.length + '개)',
      '이름순으로 적용한다: ' + all.map((f) => `npx wrangler d1 execute ${db} --remote --yes --file migrations/${f}`).join(' && '),
    );
  }
  if (matched === expected.length - 1) return check('migrations.remote', 'ok', '원격 DB가 마이그레이션 ' + expected.length + '개와 같음');
  if (matched < 0)
    return check(
      'migrations.remote',
      'warn',
      '원격 DB 스키마가 어느 마이그레이션 단계와도 맞지 않음',
      '직접 바꾼 테이블이 없는지 본다. 새 DB라면 migrations/를 이름순으로 모두 적용한다.',
    );
  const missing = expected.slice(matched + 1).map((e) => e.file);
  return check(
    'migrations.remote',
    'fail',
    missing[0] + '부터 빠짐 (빠진 파일 ' + missing.length + '개)',
    '이름순으로 적용한다: ' + missing.map((f) => `npx wrangler d1 execute ${db} --remote --yes --file migrations/${f}`).join(' && '),
  );
}

// ---- 비밀값 이름 ----

const SLACK = ['SLACK_SIGNING_SECRET', 'SLACK_BOT_TOKEN', 'ALLOWED_TEAM_ID', 'ALLOWED_CHANNEL_ID', 'ALLOWED_USER_ID'];
const put = (names: string[]) => names.map((n) => 'npx wrangler secret put ' + n).join(' && ');

export function checkSecrets(names: string[]): Check[] {
  const has = (n: string) => names.includes(n);
  const missingAccess = ['ACCESS_TEAM_DOMAIN', 'ACCESS_AUD'].filter((n) => !has(n));
  const slackMissing = SLACK.filter((n) => !has(n));
  const human = has('ALLOWED_HUMAN_EMAIL');
  const service = has('ACCESS_SERVICE_TOKEN_ID');
  return [
    missingAccess.length
      ? check('secrets.access', 'fail', '필수 비밀값이 없음: ' + missingAccess.join(', '), put(missingAccess))
      : check('secrets.access', 'ok', 'ACCESS_TEAM_DOMAIN, ACCESS_AUD 있음'),
    human
      ? check('secrets.human', 'ok', 'ALLOWED_HUMAN_EMAIL 있음' + (service ? ', ACCESS_SERVICE_TOKEN_ID 있음' : ''))
      : service
        ? check('secrets.human', 'warn', 'ALLOWED_HUMAN_EMAIL이 없어 화면(/app/)에 로그인해도 거절됨', put(['ALLOWED_HUMAN_EMAIL']))
        : check('secrets.human', 'fail', 'ALLOWED_HUMAN_EMAIL과 ACCESS_SERVICE_TOKEN_ID가 모두 없음', put(['ALLOWED_HUMAN_EMAIL', 'ACCESS_SERVICE_TOKEN_ID'])),
    slackMissing.length === SLACK.length
      ? check('secrets.slack', 'ok', 'Slack 연동을 쓰지 않음')
      : slackMissing.length
        ? check('secrets.slack', 'warn', 'Slack 비밀값이 일부만 있음. 없는 것: ' + slackMissing.join(', '), put(slackMissing))
        : check('secrets.slack', 'ok', 'Slack 비밀값 다섯 개 있음'),
  ];
}

// ---- 배포 응답 ----

// 응답에서 판정에 필요한 것만 뽑은 값. 본문은 들어오지 않는다.
export interface Probe {
  status: number;
  location: string | null;
  contract: string | null;
  serverVersion: string | null;
}

const isRedirect = (p: Probe) => [301, 302, 303, 307, 308].includes(p.status);
export function isAccessRedirect(p: Probe, base: string) {
  if (!isRedirect(p) || !p.location) return false;
  try {
    return new URL(p.location, base).hostname.endsWith('.cloudflareaccess.com');
  } catch {
    return false;
  }
}

export function checkDeployment(p: Probe | null, base: string): Check[] {
  const skip = (id: string) => check(id, 'skip', '배포 주소에 닿지 못함 (' + new URL(base).host + ')', '주소와 네트워크를 확인하고 다시 실행한다.');
  if (!p) return [skip('deploy.discovery'), skip('deploy.contract'), skip('deploy.version')];
  const worker = p.status === 200;
  return [
    worker
      ? check('deploy.discovery', 'ok', '/.well-known/oauth-protected-resource가 200')
      : check(
          'deploy.discovery',
          'fail',
          '/.well-known/oauth-protected-resource가 ' + (isAccessRedirect(p, base) ? 'Access 로그인으로 보냄' : String(p.status)),
          isAccessRedirect(p, base) ? '이 경로는 Access 애플리케이션에 넣지 않는다 (docs/SETUP.md 3단계).' : 'npx wrangler deploy가 끝났는지, 주소가 맞는지 확인한다.',
        ),
    p.contract === String(CONTRACT_VERSION)
      ? check('deploy.contract', 'ok', 'Chute-Contract가 ' + CONTRACT_VERSION)
      : check(
          'deploy.contract',
          'fail',
          p.contract ? 'Chute-Contract가 서버 코드(' + CONTRACT_VERSION + ')와 다름' : 'Chute-Contract 헤더가 없음',
          '이 저장소의 코드를 다시 배포한다: npx wrangler deploy',
        ),
    !p.serverVersion
      ? check('deploy.version', 'warn', 'Chute-Server-Version 헤더가 없음', '이 저장소의 코드를 다시 배포한다: npx wrangler deploy')
      : p.serverVersion === 'dev'
        ? check('deploy.version', 'warn', 'Chute-Server-Version이 dev임 (version_metadata 바인딩이 없음)', '"version_metadata": { "binding": "CF_VERSION_METADATA" }를 더하고 다시 배포한다.')
        : check('deploy.version', 'ok', 'Chute-Server-Version 있음'),
  ];
}

// ---- Access 보호 ----

export const PROTECTED_PATHS = ['/api/human/tickets', '/api/admin/agents', '/oauth/authorize', '/app/'];
// Access 애플리케이션에 넣을 경로 넷: PROTECTED_PATHS의 점검 주소가 아니라 Access에 적는 규칙이다(SETUP 3단계와 같다).
export const ACCESS_PROTECTED_RULES = ['/api/human/*', '/api/admin/*', '/oauth/authorize', '/app/*'];
export const OPEN_PATHS: Array<[method: string, path: string]> = [
  ['GET', '/api/app/work'],
  ['POST', '/mcp'],
];

// 자격 없이 부른 사람 경로는 Access 로그인(cloudflareaccess.com)으로 보내져야 한다.
export function checkProtected(path: string, p: Probe | null, base: string): Check {
  const id = 'access.protected ' + path;
  if (!p) return check(id, 'skip', '응답을 받지 못함');
  if (isAccessRedirect(p, base)) return check(id, 'ok', 'Access 로그인으로 보냄');
  const fix = 'Access 애플리케이션의 보호 경로에 ' + ACCESS_PROTECTED_RULES.join(', ') + ' 넷을 모두 넣는다 (' + path + '는 그중 하나다, docs/SETUP.md 3단계).';
  if (p.status === 401) return check(id, 'fail', 'Access가 막지 않고 Worker가 401을 냄', fix);
  if (p.status >= 200 && p.status < 300) return check(id, 'fail', '자격 없이 열림 (' + p.status + ')', fix);
  return check(id, 'warn', '예상 밖 응답 ' + p.status, fix);
}

// 앱 토큰·에이전트 경로는 Access가 가로채지 않고 Worker가 직접 401을 내야 한다.
export function checkOpen(method: string, path: string, p: Probe | null, base: string): Check {
  const id = 'access.open ' + method + ' ' + path;
  if (!p) return check(id, 'skip', '응답을 받지 못함');
  if (isAccessRedirect(p, base))
    return check(id, 'fail', 'Access가 이 경로를 로그인으로 가로챔. Bearer 토큰만 보내는 클라이언트가 깨짐', 'Access 애플리케이션 경로에서 ' + path + '를 뺀다 (docs/SETUP.md 3단계).');
  if (p.status === 401) return check(id, 'ok', 'Worker가 직접 401을 냄');
  return check(id, 'warn', '예상 밖 응답 ' + p.status);
}

// ---- CLI 서비스 토큰 ----

export function checkCliAuth(p: Probe | null, agents: unknown, base: string): Check {
  const id = 'cli.auth';
  if (!p) return check(id, 'skip', '응답을 받지 못함');
  if (isAccessRedirect(p, base))
    return check(id, 'fail', 'Access가 서비스 토큰을 로그인으로 보냄', '서비스 토큰을 Access의 Service Auth 정책에 넣었는지 본다 (docs/SETUP.md 3단계).');
  if (p.status === 401 || p.status === 403)
    return check(id, 'fail', '서비스 토큰이 거절됨 (' + p.status + ')', 'CF_ACCESS_CLIENT_ID/SECRET, 비밀값 ACCESS_SERVICE_TOKEN_ID, Access 정책을 다시 본다.');
  if (p.status !== 200) return check(id, 'warn', '예상 밖 응답 ' + p.status);
  // 200인데 본문을 읽지 못했으면 리더가 없다고 단정하지 않는다.
  if (!Array.isArray(agents)) return check(id, 'warn', '서비스 토큰은 통과했지만 응답 본문을 읽지 못해 리더 여부를 확인하지 못함', 'npm run doctor를 다시 실행하거나 사람이 자기 터미널에서 node src/cli/chute.ts agents로 목록을 직접 본다 (docs/SETUP.md 6단계).');
  const leader = agents.some((a) => a && typeof a === 'object' && (a as Row).role === 'leader' && (a as Row).enabled === 1);
  return leader
    ? check(id, 'ok', '서비스 토큰으로 에이전트 목록을 읽었고 리더가 있음')
    : check(id, 'warn', '서비스 토큰은 통과했지만 리더가 없음', '사람이 자기 터미널에서 순서대로 실행한다: node src/cli/chute.ts add <id> <transport> → eligible <id> 1 → leader <id> (docs/SETUP.md 6단계).');
}
