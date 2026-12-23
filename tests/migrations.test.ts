import { it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { applyMigrations } from '../src/cli/migrations';

const schema = (db: DatabaseSync) =>
  db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all();

it('빈 DB에 migrations/를 이름순으로 모두 적용해도 성공한다', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  expect(() => applyMigrations(db)).not.toThrow();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  expect(tables).toEqual(expect.arrayContaining(['tickets', 'human_tokens', 'ticket_replies', 'chute_meta', 'worker_email_wakes']));
});

it('0002와 0003은 새 DB의 스키마를 바꾸지 않는다(0001이 이미 가진 것을 더하지 않는다)', () => {
  const all = new DatabaseSync(':memory:');
  applyMigrations(all);
  const base = new DatabaseSync(':memory:');
  // 예전 설치 절차: 0001 다음 0004~0007만 적용했다.
  const files = readdirSync('migrations')
    .filter((f) => f.endsWith('.sql') && !f.startsWith('0002_') && !f.startsWith('0003_'))
    .sort();
  expect(files[0]).toBe('0001_init.sql');
  for (const f of files) base.exec(readFileSync('migrations/' + f, 'utf8'));
  expect(schema(all)).toEqual(schema(base));
});

it('0002와 0003은 이미 적용된 DB에 다시 적용해도 성공한다', () => {
  const db = new DatabaseSync(':memory:');
  applyMigrations(db);
  for (const f of ['0002_worker_email_wakes', '0003_human_tokens'])
    expect(() => db.exec(readFileSync('migrations/' + f + '.sql', 'utf8'))).not.toThrow();
});
