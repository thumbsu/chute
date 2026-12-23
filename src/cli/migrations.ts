/// <reference types="node" />
import type { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';

// migrations/의 .sql 파일 이름을 적용 순서(이름순)로 돌려준다.
export const migrationFiles = (dir = 'migrations') =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

// 설치 절차와 같게 migrations/를 이름순으로 모두 적용한다. 시험 헬퍼와 doctor가 이 함수 하나를 쓴다.
// onApplied는 파일 하나를 적용할 때마다 불리고, doctor가 단계별 기대 스키마를 모을 때 쓴다.
export function applyMigrations(sqlite: DatabaseSync, dir = 'migrations', onApplied?: (file: string) => void) {
  for (const file of migrationFiles(dir)) {
    sqlite.exec(readFileSync(dir + '/' + file, 'utf8'));
    onApplied?.(file);
  }
}
