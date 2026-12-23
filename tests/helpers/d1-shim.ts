/// <reference types="node" />
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
export function applyMigrations(sqlite: DatabaseSync, dir = 'migrations') {
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort())
    sqlite.exec(readFileSync(dir + '/' + file, 'utf8'));
}
export function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  // 설치 절차와 같게 migrations/를 이름순으로 모두 적용한다.
  applyMigrations(sqlite);
  class Statement {
    constructor(
      readonly sql: string,
      readonly args: SQLInputValue[] = [],
    ) {}
    bind(...args: SQLInputValue[]) {
      return new Statement(this.sql, args);
    }
    execute() {
      const query = sqlite.prepare(this.sql);
      const read = query.columns().length > 0;
      const results = read ? query.all(...this.args) : [];
      const changes = read ? 0 : Number(query.run(...this.args).changes);
      return { success: true, results, meta: { changes } };
    }
    async run() {
      return this.execute();
    }
    async all() {
      return this.execute();
    }
    async first(key?: string) {
      const row = sqlite.prepare(this.sql).get(...this.args);
      return key ? (row?.[key] ?? null) : (row ?? null);
    }
  }
  const DB = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map((s) => s.execute());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return { DB, sqlite };
}
