import assert from "node:assert";
import { test } from "node:test";
import { CooldownClock, parseMember, type Member } from "../src/chain.ts";
import { runChain, type Attempt, type ChainEvent, type ChainStream, type Timer, type Timers } from "../src/failover.ts";
import type { ChainConfig } from "../src/chain.ts";

const START: ChainEvent = { type: "start", message: { stopReason: "pending" } };
const TEXT: ChainEvent = { type: "text_delta", message: { stopReason: "pending" } };
const DONE: ChainEvent = { type: "done", message: { stopReason: "stop" } };
const REFUSED: ChainEvent = { type: "error", reason: "error", error: { stopReason: "error", errorMessage: "HTTP 429" } };

const POLICY = { firstTokenTimeoutMs: 1_000, cooldownMs: 60_000 };

function member(ref: string): Member {
  return parseMember(ref)!;
}

/** A fake member: emits `script`, then ends. `hang` models a member that stalls after its script. */
function scripted(script: ChainEvent[], options: { hang?: boolean; onAbort?: () => void } = {}): Attempt<ChainEvent> {
  let aborted = false;
  return {
    abort() {
      aborted = true;
      options.onAbort?.();
    },
    events: {
      [Symbol.asyncIterator]() {
        let index = 0;
        return {
          next: async (): Promise<IteratorResult<ChainEvent>> => {
            if (aborted) return { done: true, value: undefined };
            if (index < script.length) return { done: false, value: script[index++]! };
            // A pending promise that never settles is what a stalled HTTP body looks like.
            return options.hang ? new Promise<never>(() => {}) : { done: true, value: undefined };
          },
          return: async (): Promise<IteratorResult<ChainEvent>> => {
            aborted = true;
            return { done: true, value: undefined };
          },
        };
      },
    },
  };
}

/** A member whose iterator throws, as a provider does when the connection is refused outright. */
function throws(message: string): Attempt<ChainEvent> {
  return {
    abort() {},
    events: {
      [Symbol.asyncIterator](): AsyncIterator<ChainEvent> {
        return {
          next: async (): Promise<IteratorResult<ChainEvent>> => {
            throw new Error(message);
          },
        };
      },
    },
  };
}

/** A clock the tests advance by hand: a deadline fires only when the test says so. */
function manualTimers(): Timers & { fire(): void; pending(): number } {
  let queued: { fire: () => void } | undefined;
  return {
    set(_ms, fire) {
      queued = { fire };
      return queued;
    },
    clear(timer: Timer) {
      if (timer === queued) queued = undefined;
    },
    pending: () => (queued ? 1 : 0),
    fire() {
      const current = queued;
      queued = undefined;
      current?.fire();
    },
  };
}

function sink(): ChainStream<ChainEvent, unknown> & { events: ChainEvent[]; ended: unknown } {
  return {
    events: [],
    ended: undefined,
    push(event) {
      this.events.push(event);
    },
    end(result) {
      this.ended = result ?? null;
    },
    resultOf: (event) => (event as { error?: unknown; message?: unknown }).error ?? (event as { message?: unknown }).message,
    failure: (errorMessage) => ({ type: "error", reason: "error", error: { stopReason: "error", errorMessage } }),
  };
}

/** Lets the event loop run until the chain is parked on a member's pending next(). */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the first member that answers wins and the chain forwards exactly its events", async () => {
  const out = sink();
  const opened: string[] = [];
  const outcome = await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    {
      open(candidate) {
        opened.push(candidate.provider);
        return scripted([START, TEXT, DONE]);
      },
    },
    out,
    POLICY,
    new CooldownClock(() => 0),
  );
  assert.equal(outcome.kind, "succeeded");
  assert.deepStrictEqual(opened, ["zai"]);
  assert.deepStrictEqual(out.events, [START, TEXT, DONE]);
  assert.equal(out.ended, DONE.message);
});

test("a member that fails before output hands over to the next one", async () => {
  const out = sink();
  const outcome = await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    { open: (candidate) => (candidate.provider === "zai" ? scripted([REFUSED]) : scripted([START, TEXT, DONE])) },
    out,
    POLICY,
    new CooldownClock(() => 0),
  );
  assert.equal(outcome.kind, "succeeded");
  assert.equal(outcome.member.provider, "ollama");
  assert.deepStrictEqual(
    outcome.attempts.map((a) => [a.member.provider, a.kind]),
    [
      ["zai", "failed"],
      ["ollama", "succeeded"],
    ],
  );
  assert.deepStrictEqual(out.events, [START, TEXT, DONE], "the failed member's error never reaches the transcript");
});

test("a `start` that never turns into content is abandoned at the deadline", async () => {
  const out = sink();
  const timers = manualTimers();
  let stalledAborted = false;
  const running = runChain(
    [member("strata/deepseek"), member("zai/glm")],
    {
      open: (candidate) =>
        candidate.provider === "strata"
          ? scripted([START], { hang: true, onAbort: () => (stalledAborted = true) })
          : scripted([START, TEXT, DONE]),
    },
    out,
    POLICY,
    new CooldownClock(() => 0),
    {},
    timers,
  );
  await settle();
  await settle();
  assert.equal(timers.pending(), 1, "the deadline is armed while the member is silent");
  timers.fire();
  const outcome = await running;
  assert.equal(outcome.kind, "succeeded");
  assert.equal(outcome.member.provider, "zai");
  assert.deepStrictEqual(
    outcome.attempts.map((a) => [a.member.provider, a.kind, a.reason]),
    [
      ["strata", "timed out", "no first token within the configured deadline"],
      ["zai", "succeeded", "completed"],
    ],
  );
  assert.equal(stalledAborted, true, "the silent member is stopped, not left running");
  assert.deepStrictEqual(out.events, [START, TEXT, DONE], "the stalled member's `start` is not forwarded");
});

test("a silent member with no backup ends the request as a failure naming the deadline", async () => {
  const out = sink();
  const timers = manualTimers();
  const running = runChain(
    [member("strata/deepseek")],
    { open: () => scripted([START], { hang: true }) },
    out,
    POLICY,
    new CooldownClock(() => 0),
    {},
    timers,
  );
  await settle();
  await settle();
  timers.fire();
  const outcome = await running;
  assert.equal(outcome.kind, "failed");
  assert.equal(outcome.attempts[0]?.kind, "timed out");
  assert.match(
    out.events.at(-1)?.error?.errorMessage ?? "",
    /^every member failed: strata\/deepseek \(timed out: no first token/,
  );
});

test("a member that answers before the deadline is never abandoned", async () => {
  const out = sink();
  const timers = manualTimers();
  const outcome = await runChain(
    [member("zai/glm")],
    { open: () => scripted([START, TEXT, DONE]) },
    out,
    POLICY,
    new CooldownClock(() => 0),
    {},
    timers,
  );
  assert.equal(outcome.kind, "succeeded");
  assert.equal(timers.pending(), 0, "the deadline is cleared once content arrives");
  assert.deepStrictEqual(out.events, [START, TEXT, DONE]);
});

test("the deadline is off once content flows: a slow streamer is not abandoned", async () => {
  const out = sink();
  const timers = manualTimers();
  // The member stalls *between* content events, after its first token.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let seen = 0;
  const slow: Attempt<ChainEvent> = {
    abort() {},
    events: (async function* () {
      yield START;
      yield TEXT;
      seen++;
      await gate;
      yield DONE;
    })(),
  };
  const running = runChain([member("zai/glm")], { open: () => slow }, out, POLICY, new CooldownClock(() => 0), {}, timers);
  for (let i = 0; i < 6 && seen === 0; i++) await settle();
  assert.equal(seen, 1, "the member has started streaming");
  assert.equal(timers.pending(), 0, "no deadline is armed while a member is streaming");
  release();
  const outcome = await running;
  assert.equal(outcome.kind, "succeeded");
  assert.equal(outcome.attempts[0]?.kind, "succeeded");
  assert.deepStrictEqual(out.events, [START, TEXT, DONE]);
});

test("a success clears a cooldown the member earned earlier", async () => {
  let now = 0;
  const cooldowns = new CooldownClock(() => now);
  const fail = () => scripted([REFUSED]);
  const succeed = () => scripted([START, DONE]);
  // Turn 1: the member fails and earns a cooldown.
  await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    { open: (candidate) => (candidate.provider === "zai" ? fail() : succeed()) },
    sink(),
    POLICY,
    cooldowns,
  );
  assert.equal(cooldowns.remaining("zai/glm"), 60_000);
  // Time passes, the window lapses, and the member answers.
  now = 60_001;
  assert.equal(cooldowns.isCooled("zai/glm"), false, "precondition: the window has lapsed");
  await runChain([member("zai/glm")], { open: succeed }, sink(), POLICY, cooldowns);
  // It fails again later. Had the success not cleared the record, this would be
  // its second consecutive failure and double to 120s; it must restart at 60s.
  now = 70_000;
  await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    { open: (candidate) => (candidate.provider === "zai" ? fail() : succeed()) },
    sink(),
    POLICY,
    cooldowns,
  );
  assert.equal(cooldowns.remaining("zai/glm"), 60_000, "a success restarts the backoff rather than letting it double");
});

test("an error after content is final: partial output is not replayed on another model", async () => {
  const out = sink();
  const opened: string[] = [];
  const outcome = await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    {
      open(candidate) {
        opened.push(candidate.provider);
        return scripted([START, TEXT, REFUSED]);
      },
    },
    out,
    POLICY,
    new CooldownClock(() => 0),
  );
  assert.equal(outcome.kind, "succeeded");
  assert.deepStrictEqual(opened, ["zai"]);
  assert.deepStrictEqual(out.events, [START, TEXT, REFUSED]);
});

test("a `done` with no content is a valid empty turn, not a failure", async () => {
  const out = sink();
  const opened: string[] = [];
  const outcome = await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    {
      open(candidate) {
        opened.push(candidate.provider);
        return scripted([START, DONE]);
      },
    },
    out,
    POLICY,
    new CooldownClock(() => 0),
  );
  assert.equal(outcome.kind, "succeeded");
  assert.deepStrictEqual(opened, ["zai"], "an empty answer is still an answer; the next model is not consulted");
  assert.deepStrictEqual(out.events, [START, DONE]);
});

test("a stream that ends after content without a terminal event still counts as answered", async () => {
  const out = sink();
  const outcome = await runChain(
    [member("zai/glm")],
    { open: () => scripted([START, TEXT]) },
    out,
    POLICY,
    new CooldownClock(() => 0),
  );
  assert.equal(outcome.kind, "succeeded");
  assert.match(outcome.reason, /ended after content/);
});

test("a member whose stream throws before output is a cold failure, not a crash", async () => {
  const out = sink();
  const outcome = await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    { open: (candidate) => (candidate.provider === "zai" ? throws("ECONNREFUSED 127.0.0.1:11434") : scripted([START, DONE])) },
    out,
    POLICY,
    new CooldownClock(() => 0),
  );
  assert.equal(outcome.kind, "succeeded");
  assert.deepStrictEqual(
    outcome.attempts.map((a) => [a.member.provider, a.kind, a.reason]),
    [
      ["zai", "failed", "ECONNREFUSED 127.0.0.1:11434"],
      ["ollama", "succeeded", "completed"],
    ],
  );
});

test("when every member fails the error names each one and why", async () => {
  const out = sink();
  const outcome = await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    {
      open: (candidate) =>
        scripted([
          { type: "error", reason: "error", error: { stopReason: "error", errorMessage: `${candidate.provider} is down` } },
        ]),
    },
    out,
    POLICY,
    new CooldownClock(() => 0),
  );
  assert.equal(outcome.kind, "failed");
  assert.equal(
    out.events.at(-1)?.error?.errorMessage,
    "every member failed: zai/glm (failed: zai is down); ollama/qwen (failed: ollama is down)",
  );
});

test("a chain with no members ends with an honest error", async () => {
  const out = sink();
  const outcome = await runChain([], { open: () => scripted([DONE]) }, out, POLICY, new CooldownClock(() => 0));
  assert.equal(outcome.kind, "failed");
  assert.equal(out.events.at(-1)?.error?.errorMessage, "chain has no members");
});

test("a cooled member is tried last instead of not at all", async () => {
  const out = sink();
  const cooldowns = new CooldownClock(() => 0);
  cooldowns.recordFailure("zai/glm", 60_000);
  const opened: string[] = [];
  await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    {
      open(candidate) {
        opened.push(candidate.provider);
        return scripted([REFUSED]);
      },
    },
    out,
    POLICY,
    cooldowns,
  );
  assert.deepStrictEqual(opened, ["ollama", "zai"]);
});

test("a failure earns the member a cooldown; a success leaves no cooldown", async () => {
  const cooldowns = new CooldownClock(() => 0);
  await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    { open: (candidate) => (candidate.provider === "zai" ? scripted([REFUSED]) : scripted([START, DONE])) },
    sink(),
    POLICY,
    cooldowns,
  );
  assert.equal(cooldowns.remaining("zai/glm"), 60_000);
  assert.equal(cooldowns.remaining("ollama/qwen"), 0);
});

test("a caller abort ends the chain as aborted and never opens another member", async () => {
  const out = sink();
  const controller = new AbortController();
  controller.abort();
  const opened: string[] = [];
  const outcome = await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    {
      open(candidate) {
        opened.push(candidate.provider);
        return scripted([REFUSED]);
      },
    },
    out,
    POLICY,
    new CooldownClock(() => 0),
    { signal: controller.signal },
  );
  assert.equal(outcome.kind, "aborted");
  assert.deepStrictEqual(opened, []);
});

test("a member that reports an abort ends the chain instead of failing over", async () => {
  const out = sink();
  const opened: string[] = [];
  const outcome = await runChain(
    [member("zai/glm"), member("ollama/qwen")],
    {
      open(candidate) {
        opened.push(candidate.provider);
        return scripted([
          { type: "error", reason: "aborted", error: { stopReason: "aborted", errorMessage: "Request aborted" } },
        ]);
      },
    },
    out,
    POLICY,
    new CooldownClock(() => 0),
  );
  assert.equal(outcome.kind, "aborted");
  assert.deepStrictEqual(opened, ["zai"]);
  assert.deepStrictEqual(
    outcome.attempts.map((a) => a.kind),
    ["aborted"],
  );
});
