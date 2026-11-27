/**
 * The streaming half of a chain: try the members in order and hand over to the
 * next one when a member fails cold or stays silent too long.
 *
 * Everything provider-shaped is passed in, so the tests drive it with fake
 * members and a fake clock and nothing here imports pi.
 */

import type { Member } from "./chain.ts";
import { memberKey, orderMembers, type CooldownClock } from "./chain.ts";

/**
 * What a chain needs to read off a stream event. pi's `AssistantMessageEvent`
 * satisfies this; so does the tests' minimal event, which is the point: the
 * decision logic is checked without a provider.
 */
export interface ChainEvent {
  type: string;
  reason?: string;
  error?: { stopReason?: string; errorMessage?: string };
  message?: { stopReason?: string; errorMessage?: string };
}

/**
 * An event stream the chain can forward to. The host supplies the two
 * conversions that depend on its concrete event type: the final message a
 * terminal event carries, and the error event for when the chain itself gives up.
 */
export interface ChainStream<Event, Result> {
  push(event: Event): void;
  end(result?: Result): void;
  /** The message a `done` or `error` event settles the request with. */
  resultOf(event: Event): Result;
  failure(errorMessage: string): Event;
}

export interface Attempt<Event> {
  /** Emits `start` once the member accepted the request, then content, then `done` or `error`. */
  events: AsyncIterable<Event>;
  /** Stops the member. A member that already finished is a no-op to abort. */
  abort(): void;
}

export interface AttemptContext {
  signal?: AbortSignal | undefined;
}

export interface FailoverPolicy {
  /** A member that emits nothing within this window is abandoned for the next one. */
  firstTokenTimeoutMs: number;
  /** Base cooldown of a failed member; doubles per consecutive failure. */
  cooldownMs: number;
}

export type Timer = unknown;

export interface Timers {
  set(ms: number, fire: () => void): Timer;
  clear(timer: Timer): void;
}

export interface CandidateSource<Event> {
  /**
   * Opens one attempt on a member. An unresolvable member resolves to a stream
   * that fails before `start`, so the chain treats it like any other cold failure.
   */
  open(member: Member, context: AttemptContext): Attempt<Event>;
}

export type OutcomeKind = "succeeded" | "failed" | "aborted" | "timed out";

export interface AttemptRecord {
  member: Member;
  kind: OutcomeKind;
  reason: string;
}

export interface ChainOutcome extends AttemptRecord {
  /** Every member tried, in attempt order, ending with the one that decided the outcome. */
  attempts: AttemptRecord[];
}

/**
 * Where a member stands. The three states are the only legal ones:
 *
 * - `silent`: nothing has come back yet. The deadline is armed. Giving up here
 *   is always safe: the transcript has nothing from this member.
 * - `answered`: an event after `start` arrived. The deadline is off, because
 *   the member is working; an error now is final, because its output is already
 *   in the transcript and another model would duplicate it.
 *
 * `start` on its own moves nothing: a member can accept the request and then
 * stall in prefill, which is the exact failure this exists for. It is held
 * until the member answers, so a stalled member never puts a `start` in the
 * transcript that the next member then has to live under.
 */
type MemberState = { silent: true } | { silent: false };

function describe(event: ChainEvent | undefined): string {
  const message = event?.error ?? event?.message;
  return message?.errorMessage ?? message?.stopReason ?? event?.reason ?? "unknown error";
}

/** What waiting on a member's next event produced. */
type Step<Event> = { kind: "event"; event: Event } | { kind: "ended" } | { kind: "silent" };

/**
 * Waits for the member's next event, but no longer than `timeoutMs` when one
 * is given. The timer is always cleared, so a fast member leaks nothing.
 */
async function nextWithin<Event extends ChainEvent>(
  iterator: AsyncIterator<Event>,
  timeoutMs: number | undefined,
  timers: Timers,
): Promise<Step<Event>> {
  let timer: Timer | undefined;
  const deadline = new Promise<Step<Event>>((resolve) => {
    timer = timeoutMs === undefined ? undefined : timers.set(timeoutMs, () => resolve({ kind: "silent" }));
  });
  const next = iterator
    .next()
    .then((result): Step<Event> => (result.done ? { kind: "ended" } : { kind: "event", event: result.value }));
  const step = await Promise.race([next, deadline]);
  if (timer !== undefined) timers.clear(timer);
  return step;
}

/**
 * Runs members in order until one succeeds. Only the winning member's events
 * reach `out`; a losing member contributes nothing to the transcript.
 */
export async function runChain<Event extends ChainEvent, Result>(
  candidates: readonly Member[],
  source: CandidateSource<Event>,
  out: ChainStream<Event, Result>,
  policy: FailoverPolicy,
  cooldowns: CooldownClock,
  context: AttemptContext = {},
  timers: Timers = {
    set: (ms, fire) => setTimeout(fire, ms),
    clear: (timer) => clearTimeout(timer as NodeJS.Timeout),
  },
): Promise<ChainOutcome> {
  const ordered = orderMembers([...candidates], (member) => cooldowns.isCooled(memberKey(member)));
  const attempts: AttemptRecord[] = [];

  for (const member of ordered) {
    if (context.signal?.aborted) return { member, kind: "aborted", reason: "request aborted", attempts };
    const record = await attemptMember(member, source, out, policy, cooldowns, context, timers);
    attempts.push(record);
    if (record.kind === "succeeded" || record.kind === "aborted") return { ...record, attempts };
  }

  const tried = attempts.map(({ member, kind, reason }) => `${memberKey(member)} (${kind}: ${reason})`);
  const reason = attempts.length > 0 ? `every member failed: ${tried.join("; ")}` : "chain has no members";
  out.push(out.failure(reason));
  out.end();
  const last = attempts.at(-1)?.member ?? ordered.at(-1)!;
  return { member: last, kind: "failed", reason, attempts };
}

async function attemptMember<Event extends ChainEvent, Result>(
  member: Member,
  source: CandidateSource<Event>,
  out: ChainStream<Event, Result>,
  policy: FailoverPolicy,
  cooldowns: CooldownClock,
  context: AttemptContext,
  timers: Timers,
): Promise<AttemptRecord> {
  const key = memberKey(member);
  const attempt = source.open(member, context);
  const iterator = attempt.events[Symbol.asyncIterator]();
  let state: MemberState = { silent: true };
  // The `start` a silent member sent, released to the transcript only if it answers.
  let heldStart: Event | undefined;

  const giveUp = (kind: "failed" | "timed out", reason: string): AttemptRecord => {
    cooldowns.recordFailure(key, policy.cooldownMs);
    return { member, kind, reason };
  };

  try {
    while (true) {
      const step = await nextWithin(iterator, state.silent ? policy.firstTokenTimeoutMs : undefined, timers);
      if (step.kind === "silent") return giveUp("timed out", "no first token within the configured deadline");
      if (step.kind === "ended") {
        if (state.silent) return giveUp("failed", "stream ended before any content");
        // Content was forwarded but the member never sent its terminal event; what
        // reached pi is usable, and pi finalizes the message itself.
        return { member, kind: "succeeded", reason: "stream ended after content" };
      }
      const event = step.event;
      if (event.type === "error") {
        if (event.reason === "aborted" || context.signal?.aborted) {
          if (!state.silent) out.push(event);
          out.end(out.resultOf(event));
          return { member, kind: "aborted", reason: describe(event) };
        }
        if (!state.silent) {
          // Partial output is already in the transcript; another model would duplicate it.
          out.push(event);
          out.end(out.resultOf(event));
          return { member, kind: "succeeded", reason: describe(event) };
        }
        return giveUp("failed", describe(event));
      }
      // `start` alone is not an answer: a member can accept the request and then
      // stall in prefill, which is the exact failure this exists for. It is held
      // until the member answers so a stalled one puts nothing in the transcript.
      if (state.silent && event.type === "start") {
        heldStart = event;
        continue;
      }
      if (state.silent) {
        // First content, or a `done` with no content at all: either way the member
        // answered, and an empty turn is a valid turn.
        state = { silent: false };
        if (heldStart) out.push(heldStart);
      }
      out.push(event);
      if (event.type === "done") {
        out.end(out.resultOf(event));
        cooldowns.clear(key);
        return { member, kind: "succeeded", reason: "completed" };
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (context.signal?.aborted) return { member, kind: "aborted", reason };
    if (!state.silent) {
      out.push(out.failure(reason));
      out.end();
      return { member, kind: "succeeded", reason };
    }
    return giveUp("failed", reason);
  } finally {
    // Released unless the member won: a failed or silent member is stopped, a
    // silent one most of all, so it cannot keep a local GPU busy for nothing.
    attempt.abort();
  }
}
