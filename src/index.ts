/**
 * pi-model-chain: `chain/<name>` models that fall over to their next member when
 * one is unavailable or too slow to start.
 *
 * A chain is a model, selectable anywhere a model is: `pi --model`, settings,
 * and the `model:` frontmatter of a `@tintinweb/pi-subagents` agent. Subagents
 * are child sessions in the parent process, so they resolve models through the
 * same registry this extension streams through, which is what makes the
 * failover apply to them too, with nothing subagent-specific here.
 *
 * Config, in `~/.pi/agent/settings.json` (a trusted project may add its own):
 *
 *   "chains": {
 *     "work": ["zai/glm-5.3-flash", "litellm/glm-5.3-flash", "ollama/qwen3.6:35b-a3b"],
 *     "careful": {
 *       "members": ["zai/glm-5.3", "deepseek/deepseek-v4-pro:high"],
 *       "firstTokenTimeoutMs": 60000,
 *       "cooldownMs": 120000
 *     }
 *   }
 *
 * A member is `provider/modelId`, optionally with a pi thinking level after a
 * colon. Members are real models from pi's registry, so each keeps its own
 * credentials, endpoint and API.
 */

import fs from "node:fs";
import path from "node:path";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ModelRegistry, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  PROVIDER,
  CooldownClock,
  memberKey,
  parseChain,
  type ChainConfig,
  type Member,
} from "./chain.ts";
import { runChain, type CandidateSource, type ChainOutcome, type ChainStream } from "./failover.ts";
import { publishChainRows } from "./converge.ts";
import { findMember, rowsFor } from "./rows.ts";

/**
 * Module scope on purpose. Pi runs a subagent as a child session in the same
 * process and builds each session's extensions from the same loaded module, so
 * this is the one place a parent and its children share what has failed. A
 * per-session copy would have every child re-try the provider its parent just
 * watched fail.
 */
const cooldowns = new CooldownClock();

const FALLBACK: ChainConfig = {
  members: [],
  firstTokenTimeoutMs: DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  cooldownMs: DEFAULT_COOLDOWN_MS,
};

/** Undefined when the file exists but does not parse: reported, not silently ignored. */
function readChains(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"))?.chains;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return fs.existsSync(file) ? undefined : {};
  }
}

/** Project chains replace global ones of the same name, and only a trusted project contributes. */
function loadChains(cwd: string, trusted: boolean): { chains: Map<string, ChainConfig>; invalid: string[] } {
  const files = [path.join(getAgentDir(), "settings.json")];
  if (trusted) files.push(path.join(cwd, CONFIG_DIR_NAME, "settings.json"));
  const chains = new Map<string, ChainConfig>();
  const invalid: string[] = [];
  for (const file of files) {
    const parsed = readChains(file);
    if (parsed === undefined) {
      invalid.push(file);
      continue;
    }
    for (const [name, value] of Object.entries(parsed)) {
      const chain = parseChain(value, FALLBACK);
      if (chain) chains.set(name, chain);
      else invalid.push(`${file}: chains.${name}`);
    }
  }
  return { chains, invalid };
}

/** An unresolvable member has no model to describe itself with; the id is all that is known. */
function chainPlaceholder(member: Member): Model<Api> {
  return {
    id: member.modelId,
    name: member.modelId,
    api: PROVIDER,
    provider: member.provider,
    baseUrl: PROVIDER,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 0,
    maxTokens: 0,
  };
}

function failedMessage(model: Model<Api>, errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

/**
 * Streams members through pi's registry. Each member gets its own abort
 * controller linked to the caller's signal, so abandoning a silent member
 * closes its request without touching the members after it.
 */
function registrySource(
  registry: ModelRegistry,
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
): CandidateSource<AssistantMessageEvent> {
  return {
    open(member) {
      const model = findMember(member, registry);
      if (!model) {
        return {
          abort() {},
          events: (async function* (): AsyncIterable<AssistantMessageEvent> {
            yield {
              type: "error",
              reason: "error",
              error: failedMessage(chainPlaceholder(member), `${memberKey(member)} is not in the model registry`),
            };
          })(),
        };
      }
      const controller = new AbortController();
      const caller = options?.signal;
      if (caller?.aborted) controller.abort(caller.reason);
      caller?.addEventListener("abort", () => controller.abort(caller.reason), { once: true });
      // A member's own `:level` wins over the chain's, as if the member were selected directly.
      // `off` is a session level that means "no reasoning request"; the stream option
      // has no such value, so it is expressed by sending none.
      const thinkingLevel = member.thinkingLevel === "off" ? undefined : (member.thinkingLevel ?? options?.reasoning);
      // The chain's own credentials are placeholders; each member resolves its own.
      const { apiKey: _apiKey, headers: _headers, env: _env, signal: _signal, reasoning: _reasoning, ...rest } = options ?? {};
      const memberOptions: SimpleStreamOptions = { ...rest, signal: controller.signal };
      // Unset rather than undefined: with no level, the member's own default applies.
      if (thinkingLevel !== undefined) memberOptions.reasoning = thinkingLevel;
      return { abort: () => controller.abort(), events: registry.streamSimple(model, context, memberOptions) };
    },
  };
}

/** pi's event stream, as the chain's generic sink. */
function sinkFor(
  model: Model<Api>,
  out: ReturnType<typeof createAssistantMessageEventStream>,
): ChainStream<AssistantMessageEvent, AssistantMessage> {
  return {
    push: (event) => out.push(event),
    end: (result) => out.end(result),
    resultOf: (event) => (event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial),
    failure: (errorMessage) => ({ type: "error", reason: "error", error: failedMessage(model, errorMessage) }),
  };
}

type Notify = (message: string, type: "info" | "warning" | "error") => void;

export default function (pi: ExtensionAPI) {
  function streamChain(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined) {
    const out = createAssistantMessageEventStream();
    const chain = chains.get(model.id);
    if (!chain || !registry) {
      out.push({ type: "error", reason: "error", error: failedMessage(model, `Chain ${model.id} is not configured`) });
      out.end();
      return out;
    }
    const run = runChain(chain.members, registrySource(registry, context, options), sinkFor(model, out), chain, cooldowns, {
      signal: options?.signal,
    });
    // A hand-over is the one thing the transcript cannot show, so it is said.
    void run
      .then((outcome: ChainOutcome) => announce(notify, model, outcome))
      .catch((error: unknown) => notify(`chain/${model.id}: ${error instanceof Error ? error.message : String(error)}`, "error"));
    return out;
  }

  let chains = new Map<string, ChainConfig>();
  let registry: ModelRegistry | undefined;
  let notify: Notify = () => undefined;

  /** Replace the chain provider's models. The stream handler is bound once and reads `registry` at request time. */
  function registerProvider(_name: string, models: ProviderModelConfig[]): void {
    pi.registerProvider(PROVIDER, {
      name: "Chains",
      // pi requires these; each member uses its own endpoint and key.
      baseUrl: PROVIDER,
      api: PROVIDER,
      apiKey: PROVIDER,
      models,
      streamSimple: streamChain,
    });
  }

  // pi restores a resumed session's model before session_start, so every name exists first.
  chains = loadChains(process.cwd(), true).chains;
  if (chains.size > 0) registerProvider(PROVIDER, rowsFor(chains, { find: () => undefined }));

  pi.on("session_start", async (_event, ctx) => {
    registry = ctx.modelRegistry;
    const loaded = loadChains(ctx.cwd, ctx.isProjectTrusted());
    chains = loaded.chains;
    // A subagent has no UI of its own; its hand-overs are in its transcript, which the
    // parent's fleet view shows, so only a session with a UI is told.
    notify = ctx.hasUI ? (message, type) => ctx.ui.notify(message, type) : () => undefined;
    // Placeholders, then the refresh, then rows against the settled registry (#3).
    const missing = await publishChainRows(chains, ctx.modelRegistry, PROVIDER, { registerProvider });
    if (missing.length > 0) notify(`Chains cannot find models yet: ${missing.join(", ")}`, "warning");
    if (loaded.invalid.length > 0) notify(`Chains ignored invalid config: ${loaded.invalid.join(", ")}`, "warning");
  });
}

/**
 * A hand-over is the one thing the transcript cannot show, so it is told to the
 * operator through the UI. Deliberately not `pi.sendMessage`: that would put
 * the notice in front of the model and cost a turn to answer it.
 */
function announce(notify: Notify, model: Model<Api>, outcome: ChainOutcome): void {
  const lost = outcome.attempts.filter((attempt) => attempt.kind !== "succeeded");
  if (lost.length === 0) return;
  const from = lost.map((attempt) => `${memberKey(attempt.member)} (${attempt.reason})`).join(", ");
  const to = outcome.kind === "succeeded" ? `continued on ${memberKey(outcome.member)}` : "no member could take over";
  notify(`chain/${model.id}: ${from}; ${to}`, outcome.kind === "succeeded" ? "warning" : "error");
}
