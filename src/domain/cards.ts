// 카드 상태와 ack 단계를 정하는 유일한 함수(원칙 P4). get_ticket, 앱 작업 피드, 스레드 상세가 모두 이것을 쓴다.
export type CardState = 'queued' | 'in_progress' | 'needs_reply' | 'needs_approval' | 'done' | 'failed_or_held';
export type Ack = 'sent' | 'fetched' | 'claimed' | 'replied' | 'delivered_to_leader';
export type CardTicket = {
  status: string;
  kind: string;
  waiting_question_id: string | null;
  fetched_at: number | null;
  claimed_at: number | null;
};
export type CardResult = { audience: string; acked_at: number | null; outcome: string | null } | null;

export function cardView(t: CardTicket, closing: CardResult, askType: string | null) {
  let card_state: CardState = 'queued';
  if (t.status === 'done') card_state = 'done';
  else if (['failed', 'timed_out', 'cancelled'].includes(t.status)) card_state = 'failed_or_held';
  else if (t.status === 'open' && t.waiting_question_id)
    card_state = askType === 'approval' ? 'needs_approval' : 'needs_reply';
  else if (t.status === 'claimed' || (t.status === 'open' && t.kind === 'parent')) card_state = 'in_progress';
  let ack: Ack = 'sent';
  if (closing) ack = closing.audience === 'leader' && closing.acked_at != null ? 'delivered_to_leader' : 'replied';
  else if (t.claimed_at != null || t.status === 'claimed') ack = 'claimed';
  else if (t.fetched_at != null) ack = 'fetched';
  return { card_state, ack };
}
