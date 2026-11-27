import assert from "node:assert";
import { test } from "node:test";
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  MAX_COOLDOWN_MS,
  CooldownClock,
  type ChainConfig,
  isColdFailure,
  memberKey,
  orderMembers,
  parseChain,
  parseMember,
} from "../src/chain.ts";

const FALLBACK: ChainConfig = {
  members: [],
  firstTokenTimeoutMs: DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  cooldownMs: DEFAULT_COOLDOWN_MS,
};

test("a chain given as a list keeps its order and defaults", () => {
  const chain = parseChain(["zai/glm-5.3-flash", "ollama/qwen3.6:35b-a3b-coding-mxfp8"], FALLBACK);
  assert.deepStrictEqual(chain?.members, [
    { provider: "zai", modelId: "glm-5.3-flash" },
    { provider: "ollama", modelId: "qwen3.6:35b-a3b-coding-mxfp8" },
  ]);
  assert.equal(chain?.firstTokenTimeoutMs, DEFAULT_FIRST_TOKEN_TIMEOUT_MS);
  assert.equal(chain?.cooldownMs, DEFAULT_COOLDOWN_MS);
});

test("a chain given as an object carries its own timeouts", () => {
  const chain = parseChain({ members: ["zai/glm-5.3-flash"], firstTokenTimeoutMs: 5_000, cooldownMs: 15_000 }, FALLBACK);
  assert.equal(chain?.firstTokenTimeoutMs, 5_000);
  assert.equal(chain?.cooldownMs, 15_000);
});

test("an unusable chain is reported, never guessed at", () => {
  assert.equal(parseChain([], FALLBACK), undefined);
  assert.equal(parseChain({ members: [] }, FALLBACK), undefined);
  assert.equal(parseChain("zai/glm-5.3-flash", FALLBACK), undefined);
  assert.equal(parseChain({ members: ["not-a-model"] }, FALLBACK), undefined);
  assert.equal(parseChain(42, FALLBACK), undefined);
  assert.equal(parseChain(undefined, FALLBACK), undefined);
});

test("a member reference may carry a thinking level, but a colon inside an id is not one", () => {
  assert.deepStrictEqual(parseMember("zai/glm-5.3-flash:high"), {
    provider: "zai",
    modelId: "glm-5.3-flash",
    thinkingLevel: "high",
  });
  assert.deepStrictEqual(parseMember("ollama/qwen3.6:35b-a3b-coding-mxfp8"), {
    provider: "ollama",
    modelId: "qwen3.6:35b-a3b-coding-mxfp8",
  });
  assert.deepStrictEqual(parseMember("zai/glm-5.3:HIGH"), { provider: "zai", modelId: "glm-5.3", thinkingLevel: "high" });
  // "xxhigh" is not a pi level, so the colon stays part of the id rather than being eaten.
  assert.deepStrictEqual(parseMember("zai/glm-5.3:xxhigh"), { provider: "zai", modelId: "glm-5.3:xxhigh" });
  assert.equal(parseMember("zai/"), undefined);
  assert.equal(parseMember("zai"), undefined);
  assert.equal(parseMember("/glm"), undefined);
  assert.equal(parseMember(null), undefined);
  assert.equal(parseMember(7), undefined);
});

test("bad timeouts fall back to the default instead of becoming zero", () => {
  const chain = parseChain({ members: ["a/b"], firstTokenTimeoutMs: 0, cooldownMs: -5 }, FALLBACK);
  assert.equal(chain?.firstTokenTimeoutMs, DEFAULT_FIRST_TOKEN_TIMEOUT_MS);
  assert.equal(chain?.cooldownMs, DEFAULT_COOLDOWN_MS);
  const nan = parseChain({ members: ["a/b"], firstTokenTimeoutMs: Number.NaN }, FALLBACK);
  assert.equal(nan?.firstTokenTimeoutMs, DEFAULT_FIRST_TOKEN_TIMEOUT_MS);
});

test("a cooled member goes to the back, not out of the chain", () => {
  const members = ["a/one", "b/two", "c/three"];
  assert.deepStrictEqual(
    orderMembers(members, (member) => member === "a/one"),
    ["b/two", "c/three", "a/one"],
  );
  assert.deepStrictEqual(
    orderMembers(members, () => false),
    members,
  );
  assert.deepStrictEqual(
    orderMembers(members, () => true),
    members,
  );
});

test("cooldown doubles per consecutive failure and stops at the ceiling", () => {
  let clock = 0;
  const cooldowns = new CooldownClock(() => clock);
  const observed: number[] = [];
  for (let attempt = 1; attempt <= 9; attempt++) {
    observed.push(cooldowns.recordFailure("a/one", 10_000).until - clock);
    clock += 1_000_000;
  }
  assert.deepStrictEqual(observed, [10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 1_280_000, MAX_COOLDOWN_MS]);
});

test("a cooled member is not eligible until its window passes", () => {
  let clock = 0;
  const cooldowns = new CooldownClock(() => clock);
  cooldowns.recordFailure("a/one", 10_000);
  assert.equal(cooldowns.isCooled("a/one"), true);
  assert.equal(cooldowns.remaining("a/one"), 10_000);
  clock += 9_999;
  assert.equal(cooldowns.isCooled("a/one"), true);
  clock += 1;
  assert.equal(cooldowns.isCooled("a/one"), false);
  assert.equal(cooldowns.remaining("a/one"), 0);
  assert.equal(cooldowns.isCooled("b/two"), false);
});

test("a success clears the backoff so a recovered provider is tried first again", () => {
  const cooldowns = new CooldownClock(() => 0);
  cooldowns.recordFailure("a/one", 10_000);
  cooldowns.recordFailure("a/one", 10_000);
  assert.equal(cooldowns.isCooled("a/one"), true);
  cooldowns.clear("a/one");
  assert.equal(cooldowns.isCooled("a/one"), false);
  // A fresh member restarts the doubling rather than resuming it.
  assert.equal(cooldowns.recordFailure("a/one", 10_000).failures, 1);
});

test("only an error before any output may trigger the next member", () => {
  assert.equal(isColdFailure("error", false), true);
  assert.equal(isColdFailure("error", true), false);
  assert.equal(isColdFailure("aborted", false), false);
  assert.equal(isColdFailure("stop", false), false);
  assert.equal(isColdFailure("length", false), false);
  assert.equal(isColdFailure(undefined, false), false);
});

test("member keys are the provider/model form used in messages and cooldown maps", () => {
  assert.equal(memberKey(parseMember("ollama/qwen3.6:35b-a3b-coding-mxfp8")!), "ollama/qwen3.6:35b-a3b-coding-mxfp8");
  assert.equal(memberKey(parseMember("zai/glm-5.3-flash:high")!), "zai/glm-5.3-flash");
});
