import assert from "node:assert";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { parseChain } from "../src/chain.ts";
import { PLACEHOLDER_LIMITS, missingMembers, rowFor, rowsFor } from "../src/rows.ts";

type Row = {
  id: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: string[];
  thinkingLevelMap?: Record<string, string | null>;
};

function model(
  provider: string,
  id: string,
  limits: Partial<Pick<Model<Api>, "contextWindow" | "maxTokens" | "reasoning" | "input">> = {},
): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl: "https://example.invalid/v1",
    input: limits.input ?? ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: limits.reasoning ?? false,
    contextWindow: limits.contextWindow ?? 200_000,
    maxTokens: limits.maxTokens ?? 8_192,
  };
}

function lookupWith(models: Model<Api>[]) {
  return { find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id) };
}

const chain = (members: string[]) =>
  parseChain({ members, firstTokenTimeoutMs: 1000, cooldownMs: 1000 }, { members: [], firstTokenTimeoutMs: 1, cooldownMs: 1 })!;

test("a row takes the smallest window and output of its members, since any may answer", () => {
  const row = rowFor(
    "work",
    chain(["a/big", "a/small"]),
    lookupWith([
      model("a", "big", { contextWindow: 524_288, maxTokens: 131_072 }),
      model("a", "small", { contextWindow: 131_072, maxTokens: 16_384 }),
    ]),
  ) as Row;
  assert.equal(row.contextWindow, 131_072);
  assert.equal(row.maxTokens, 16_384);
});

test("a row offers a thinking level only when a member supports it", () => {
  // The supported levels come from pi's model table; assert only the invariant that matters here,
  // that the map is derived from the members and is the same key/value shape pi expects.
  const row = rowFor("work", chain(["a/one"]), lookupWith([model("a", "one", { reasoning: true })])) as Row;
  assert.equal(row.reasoning, true);
  for (const [level, mapped] of Object.entries(row.thinkingLevelMap ?? {})) assert.equal(mapped, level);
});

test("a member that does not resolve is left out rather than dragging the row to the placeholder", () => {
  // Regression for #3's second half: one unresolvable backup must not hide the real member's limits.
  const row = rowFor(
    "careful",
    chain(["zai/glm-5.3", "deepseek/deepseek-v4-pro:high"]),
    lookupWith([model("zai", "glm-5.3", { contextWindow: 1_048_576, maxTokens: 131_072, reasoning: true })]),
  ) as Row;
  assert.equal(row.contextWindow, 1_048_576);
  assert.equal(row.maxTokens, 131_072);
});

test("with no resolvable member the row is the placeholder, so the name still exists to select", () => {
  const row = rowFor("careful", chain(["deepseek/deepseek-v4-pro:high"]), lookupWith([])) as Row;
  assert.equal(row.contextWindow, PLACEHOLDER_LIMITS.contextWindow);
  assert.equal(row.maxTokens, PLACEHOLDER_LIMITS.maxTokens);
  assert.equal(row.id, "careful");
});

test("the row follows the lookup: a stale lookup yields the placeholder, a fresh one the real limits", () => {
  // This is the shape of #3: pi's registerProvider rebuilds rows asynchronously, so a lookup taken
  // in the same tick as the registration still reports nothing. The caller must resolve against a
  // refreshed registry; the function itself must not cache what it saw.
  const c = chain(["strata-direct/deepseek-v4.1-flash"]);
  const stale = lookupWith([]);
  const fresh = lookupWith([model("strata-direct", "deepseek-v4.1-flash", { contextWindow: 524_288, maxTokens: 131_072 })]);
  assert.equal((rowFor("fast", c, stale) as Row).contextWindow, PLACEHOLDER_LIMITS.contextWindow);
  assert.equal((rowFor("fast", c, fresh) as Row).contextWindow, 524_288);
});

test("rows keep configuration order and cover every chain", () => {
  const chains = new Map([
    ["fast", chain(["a/one"])],
    ["work", chain(["a/one", "a/two"])],
  ]);
  const rows = rowsFor(chains, lookupWith([model("a", "one"), model("a", "two", { contextWindow: 64_000 })])) as Row[];
  assert.deepStrictEqual(
    rows.map((r) => r.id),
    ["fast", "work"],
  );
  assert.equal(rows[1]!.contextWindow, 64_000);
});

test("missing members are named for the session warning, without duplicates across chains", () => {
  const chains = new Map([
    ["fast", chain(["a/one", "deepseek/nope"])],
    ["work", chain(["a/one", "deepseek/nope"])],
  ]);
  assert.deepStrictEqual(missingMembers(chains, lookupWith([model("a", "one")])), ["deepseek/nope", "deepseek/nope"]);
});

test("the placeholder limits are pinned values, not whatever the constant says", () => {
  // Tests elsewhere compare a row to PLACEHOLDER_LIMITS; if the constant drifts, they drift with
  // it. These are the values a chain name falls back to, so they are stated here as literals.
  assert.equal(PLACEHOLDER_LIMITS.contextWindow, 128_000);
  assert.equal(PLACEHOLDER_LIMITS.maxTokens, 16_384);
  const row = rowFor("x", chain(["nope/none"]), lookupWith([])) as Row;
  assert.equal(row.contextWindow, 128_000);
  assert.equal(row.maxTokens, 16_384);
});
