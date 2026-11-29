import assert from "node:assert";
import { test } from "node:test";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { parseChain } from "../src/chain.ts";
import { publishChainRows, type Registry, type RowSink } from "../src/converge.ts";
import { PLACEHOLDER_LIMITS, type Row } from "../src/rows.ts";

function model(provider: string, id: string, contextWindow: number): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl: "x",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow,
    maxTokens: 8_192,
  };
}

const chain = (members: string[]) =>
  parseChain({ members, firstTokenTimeoutMs: 1, cooldownMs: 1 }, { members: [], firstTokenTimeoutMs: 1, cooldownMs: 1 })!;
const STRATA = model("strata-direct", "deepseek-v4.1-flash", 524_288);

/**
 * pi's registry as fix #3 met it, including the part that bit the first fix.
 *
 * - `refresh({ providers })` rebuilds rows synchronously: after it, `find` answers from the
 *   refreshed set.
 * - `registerProvider` composes the provider from the rows it is handed and rebuilds the served
 *   rows *asynchronously*: until the next refresh, `find` still serves the previous set.
 *
 * So the real rows must be registered and then refreshed. Registering them last leaves the
 * registry serving the placeholders - which is what the first fix did, and what these tests
 * must be able to catch.
 */
function fakeRegistry(resolved: Model<Api>[]) {
  let serving: Model<Api>[] = [];
  const calls: ({ providers?: string[] } | undefined)[] = [];
  const published: { name: string; rows: Row[] }[] = [];
  const registry: Registry = {
    find: (p, i) => serving.find((m) => m.provider === p && m.id === i),
    async refresh(options) {
      calls.push(options);
      await Promise.resolve();
      serving = resolved;
    },
  };
  const sink: RowSink = {
    registerProvider(name, models) {
      published.push({ name, rows: models as Row[] });
      // Served rows change only on refresh, never here.
    },
  };
  return { registry, calls, published, sink, served: () => serving };
}

test("rows are real once the refresh settles: placeholders, then the member's window", async () => {
  const { registry, calls, published, sink } = fakeRegistry([STRATA]);
  const missing = await publishChainRows(
    new Map([["fast", chain(["strata-direct/deepseek-v4.1-flash"])]]),
    registry,
    "chain",
    sink,
  );
  assert.equal(published.length, 2, "published twice: once to exist, once to be right");
  assert.equal(published[0]!.rows[0]!.contextWindow, PLACEHOLDER_LIMITS.contextWindow, "first is the placeholder");
  assert.equal(published[1]!.rows[0]!.contextWindow, 524_288, "second carries the member's real window");
  assert.equal(
    published.every((p) => p.name === "chain"),
    true,
  );
  assert.deepEqual(calls, [{ providers: ["chain"] }, { providers: ["chain"] }], "a refresh after each publication");
  assert.deepEqual(missing, []);
});

test("the refresh is the last write: what the registry serves is the real rows, not placeholders", async () => {
  // The regression the first fix shipped: real rows published last, registerProvider re-armed
  // its own rebuild, and the registry went on serving the placeholders.
  const { registry, calls, sink, served } = fakeRegistry([STRATA]);
  await publishChainRows(new Map([["fast", chain(["strata-direct/deepseek-v4.1-flash"])]]), registry, "chain", sink);
  assert.deepEqual(calls.at(-1), { providers: ["chain"] }, "a refresh follows the final registration");
  assert.ok(served().includes(STRATA), "the registry serves the member after everything settles");
});

test("the real rows are resolved against the refreshed registry, not a stale one", async () => {
  const { registry, published, sink } = fakeRegistry([STRATA]);
  await publishChainRows(new Map([["fast", chain(["strata-direct/deepseek-v4.1-flash"])]]), registry, "chain", sink);
  assert.notEqual(published[1]!.rows[0]!.contextWindow, PLACEHOLDER_LIMITS.contextWindow);
  assert.equal(published[1]!.rows[0]!.contextWindow, 524_288);
});

test("members the settled registry still cannot find are reported, once per reference", async () => {
  const { registry, sink } = fakeRegistry([STRATA]);
  const missing = await publishChainRows(
    new Map([
      ["fast", chain(["strata-direct/deepseek-v4.1-flash", "deepseek/deepseek-v4-pro:high"])],
      ["work", chain(["deepseek/deepseek-v4-pro:high"])],
    ]),
    registry,
    "chain",
    sink,
  );
  assert.deepEqual(missing, ["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-pro"]);
});

test("a chain none of whose members resolve stays on the placeholder, and is still selectable", async () => {
  const { registry, published, sink } = fakeRegistry([]);
  const missing = await publishChainRows(new Map([["careful", chain(["deepseek/nope"])]]), registry, "chain", sink);
  const last = published.at(-1)!.rows[0]!;
  assert.equal(last.id, "careful");
  assert.equal(last.contextWindow, PLACEHOLDER_LIMITS.contextWindow);
  assert.deepEqual(missing, ["deepseek/nope"]);
});

test("a refresh that yields is awaited before the real rows are resolved", async () => {
  let refreshed = false;
  const registry: Registry = {
    find: () => (refreshed ? STRATA : undefined),
    async refresh() {
      await new Promise((r) => setImmediate(r));
      refreshed = true;
    },
  };
  const published: ProviderModelConfig[][] = [];
  await publishChainRows(new Map([["fast", chain(["strata-direct/deepseek-v4.1-flash"])]]), registry, "chain", {
    registerProvider: (_name, rows) => void published.push(rows),
  });
  assert.equal((published[1]![0] as Row).contextWindow, 524_288);
});

test("no chains means two publications of nothing and nothing missing", async () => {
  const { registry, calls, published, sink } = fakeRegistry([STRATA]);
  const missing = await publishChainRows(new Map(), registry, "chain", sink);
  assert.deepEqual(missing, []);
  assert.equal(calls.length, 2);
  assert.deepEqual(published.at(-1)!.rows, []);
});
