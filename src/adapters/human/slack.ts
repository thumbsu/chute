import { equalTokens, hmacSha256, hex } from '../../core/crypto';
import { readBoundedBytes } from '../../core/body';
import {
  Fault,
  record,
  required,
  type HumanChannel,
  type HumanEvent,
  type ParsedInbound,
  type Env,
  type Input,
} from '../../core/types';
const utf8 = new TextEncoder();
export function slack(e: Env, forget: (threads: string[]) => Promise<void>): HumanChannel {
  async function api(method: string, p: Input) {
    const response = await fetch('https://slack.com/api/' + method, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: 'Bearer ' + required(e.SLACK_BOT_TOKEN, 'slack_token'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(p),
    });
    if (!response.ok) throw new Error('slack_delivery_failed');
    const result = record(await response.json());
    if (result.ok !== true) throw new Error('slack_delivery_failed');
    return result;
  }
  async function post(event: HumanEvent, external: string | null) {
    const channel = required(e.ALLOWED_CHANNEL_ID, 'channel');
    const result = await api('chat.postMessage', {
      channel,
      text: event.text,
      mrkdwn: false,
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
      username: event.author ?? 'chute',
      icon_url: event.iconUrl,
      thread_ts: external?.split(':')[1],
      reply_broadcast: Boolean(external && event.notify),
      ...(event.threadId && !external
        ? { metadata: { event_type: 'chute_thread', event_payload: { thread: event.threadId } } }
        : {}),
    });
    return channel + ':' + required(result.ts, 'ts');
  }
  async function parseInbound(req: Request): Promise<ParsedInbound> {
    const ts = req.headers.get('X-Slack-Request-Timestamp') ?? '',
      sig = req.headers.get('X-Slack-Signature') ?? '';
    if (!e.SLACK_SIGNING_SECRET || !/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300)
      throw new Fault(401, 'invalid_signature');
    const bytes = await readBoundedBytes(req);
    if (!bytes.ok) throw new Fault(413, 'too_large');
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.bytes);
    if (
      !(await equalTokens(
        sig,
        'v0=' +
          hex(await hmacSha256(utf8.encode(e.SLACK_SIGNING_SECRET), utf8.encode('v0:' + ts + ':' + raw))),
      ))
    )
      throw new Fault(401, 'invalid_signature');
    const form = req.headers.get('content-type')?.includes('application/x-www-form-urlencoded');
    const data = form ? Object.fromEntries(new URLSearchParams(raw)) : record(JSON.parse(raw));
    if (!form && data.type === 'url_verification')
      return { kind: 'challenge', text: required(data.challenge, 'challenge') };
    const event = form ? data : record(data.event ?? {});
    const channel = form ? data.channel_id : event.channel,
      user = form ? data.user_id : event.user;
    if (
      !e.ALLOWED_TEAM_ID ||
      !e.ALLOWED_CHANNEL_ID ||
      !e.ALLOWED_USER_ID ||
      data.team_id !== e.ALLOWED_TEAM_ID ||
      channel !== e.ALLOWED_CHANNEL_ID ||
      user !== e.ALLOWED_USER_ID ||
      (form ? data.command !== '/chute' : event.type !== 'message' || event.bot_id || event.subtype)
    )
      return { kind: 'ignored', text: '' };
    const key = required(form ? data.trigger_id : data.event_id, 'event_id'),
      text = required(event.text, 'text').trim();
    const [first, second, ...rest] = text.split(/\s+/);
    const external = form ? null : channel + ':' + required(event.thread_ts ?? event.ts, 'ts');
    const source = form ? 'slack_slash' : 'slack';
    const command = form ? first : event.thread_ts ? first.replace(/^!(cancel|close)$/, '$1') : '';
    if ((form || first.startsWith('!')) && ['close', 'cancel'].includes(command))
      return {
        kind: command === 'close' ? 'close' : 'cancel',
        key,
        source,
        external,
        input: { id: second, summary: rest.join(' ') },
      };
    if (form && !['task', 'msg'].includes(command))
      return {
        kind: 'admin',
        key,
        source,
        external,
        input: {
          command,
          id: second,
          transport: rest[0],
          leader_eligible: rest[0] === '1',
          days: Number(second),
          channels: second === 'none' ? [] : [second],
        },
      };
    const mention = (form ? second : first)?.startsWith('@') ? (form ? second : first) : undefined;
    return {
      kind: event.thread_ts || command === 'msg' ? 'message' : 'task',
      key,
      source,
      external,
      input: {
        to: mention,
        title: form ? (mention ? rest : [second, ...rest]).join(' ') : text,
        body: command === 'msg' ? rest.join(' ') : text,
        idempotencyKey: source + ':' + key,
        threadId: command === 'msg' ? second : undefined,
      },
    };
  }
  return {
    id: 'slack',
    parseInbound,
    bindStatement: (external) => ({ channel: 'slack', external }),
    forgetThreads: forget,
    postUpdate: post,
    notifyHuman: post,
    async explainNoop(external, text) {
      await api('chat.postEphemeral', {
        channel: e.ALLOWED_CHANNEL_ID,
        user: e.ALLOWED_USER_ID,
        thread_ts: external.split(':')[1],
        text,
      });
    },
    async findRoot(thread, since) {
      let cursor = '';
      let bot: string | undefined;
      do {
        const page = await api('conversations.history', {
          channel: e.ALLOWED_CHANNEL_ID,
          oldest: String(Math.max(0, since / 1000 - 5)),
          limit: 100,
          cursor,
          include_all_metadata: true,
        });
        if (!Array.isArray(page.messages)) throw new Error('invalid_history');
        for (const value of page.messages) {
          const m = record(value),
            metadata = record(m.metadata ?? {});
          if (
            metadata.event_type !== 'chute_thread' ||
            record(metadata.event_payload ?? {}).thread !== thread
          )
            continue;
          bot ??= required((await api('auth.test', {})).bot_id, 'bot_id');
          if (m.bot_id === bot) return e.ALLOWED_CHANNEL_ID + ':' + required(m.ts, 'ts');
        }
        cursor = String(record(page.response_metadata ?? {}).next_cursor ?? '');
        if (page.has_more && !cursor) throw new Error('incomplete_history');
      } while (cursor);
      return null;
    },
  };
}
