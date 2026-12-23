import type { Env } from './types';
// 클라이언트 계약 버전(원칙 C3). 모든 응답 헤더와 MCP initialize 결과가 이 상수 하나를 쓴다.
// 계약 문서(docs/client-contract.md)의 호환 규칙이 깨질 때만 올린다.
export const CONTRACT_VERSION = 1;
export const CONTRACT_HEADER = 'Chute-Contract';
export const CONTRACT_META_KEY = 'io.github.thumbsu.chute/contractVersion';
// 서버 배포 버전(원칙 V1~V3). 헤더와 MCP initialize _meta가 이 상수와 함수 하나를 쓴다.
// Cloudflare 버전 메타데이터 바인딩이 없으면(로컬, 시험) 'dev'다.
export const SERVER_VERSION_HEADER = 'Chute-Server-Version';
export const SERVER_VERSION_META_KEY = 'io.github.thumbsu.chute/serverVersion';
export const serverVersion = (e: Pick<Env, 'CF_VERSION_METADATA'>) => e.CF_VERSION_METADATA?.id || 'dev';
