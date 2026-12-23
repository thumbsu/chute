import type { Role } from './roles';
export interface Env {
  WAKE_EMAIL?: SendEmail;
  WAKE_EMAIL_FROM?: string;
  WAKE_EMAIL_TO?: string;
  DB: D1Database;
  CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string };
  HUMAN_CHANNELS?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ALLOWED_HUMAN_EMAIL?: string;
  ACCESS_SERVICE_TOKEN_ID?: string;
  OAUTH_REDIRECT_ORIGINS?: string;
  SUBSCRIPTION_ENC_KEY?: string;
  SLACK_SIGNING_SECRET?: string;
  SLACK_BOT_TOKEN?: string;
  ALLOWED_TEAM_ID?: string;
  ALLOWED_CHANNEL_ID?: string;
  ALLOWED_USER_ID?: string;
}
export interface AgentRow {
  id: string;
  display_name: string;
  role: Exclude<Role, 'observer'>; // observer는 DB가 허용하는 2차에 켠다
  scope: 'full' | 'get_only';
  transport: 'mcp_events' | 'mcp_pull' | 'rest' | 'get_only';
  enabled: number;
  leader_eligible: number;
  policy: string;
  capabilities: string;
}
export interface TicketRow {
  id: string;
  thread_id: string;
  waiting_question_id: string | null;
  parent_id: string | null;
  status: string;
  kind: 'parent' | 'task';
  from_id: string;
  to_id: string;
  owner_role: 'leader' | null;
  title: string;
  body: string | null;
  created_trust: string;
  created_author_type: string;
  close_reason: string | null;
  fetched_at: number | null;
  claimed_at: number | null;
}
export interface ResultRow {
  id: string;
  ticket_id: string | null;
  thread_id: string | null;
  audience: string;
  to_id: string | null;
  author_type: string;
  trust: string;
  summary: string | null;
  detail: string | null;
  outcome: string | null;
}
export interface WakeEventRow {
  id: string;
  event_key: string;
  attempts: number;
  result_id: string;
  batch_id: string | null;
  batch_body: string | null;
}
// 멘션이 이름으로 읽는 한 토큰(`@` 뒤 공백·`@` 없는 덩어리). 멘션 파서와 표시 이름 검증이 같은 규칙을 쓴다.
export const MENTION_TOKEN = /[^\s@]+/;
export class Fault extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
  payload() {
    return { error: this.message, hint: this.hint };
  }
}
export function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Fault(400, 'invalid_' + name);
  return value;
}
export type Input = Record<string, unknown>;
export function record(value: unknown): Input {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Fault(400, 'invalid_object');
  return Object.fromEntries(Object.entries(value));
}
export interface HumanEvent {
  id: string;
  threadId: string | null;
  text: string;
  author?: string;
  iconUrl?: string;
  notify: boolean;
  createdAt: number;
}
export type ParsedInbound =
  | { kind: 'ignored' | 'challenge'; text: string }
  | {
      kind: 'task' | 'message' | 'cancel' | 'close' | 'admin';
      external: string | null;
      source: string;
      key: string;
      input: Input;
    };
export interface HumanChannel {
  id: string;
  postUpdate(event: HumanEvent, external: string | null): Promise<string>;
  notifyHuman(event: HumanEvent, external: string | null): Promise<string>;
  parseInbound(req: Request): Promise<ParsedInbound>;
  bindStatement(external: string): { channel: string; external: string };
  findRoot(thread: string, since: number): Promise<string | null>;
  forgetThreads(threads: string[]): Promise<void>;
  explainNoop?(external: string, text: string): Promise<void>;
}
