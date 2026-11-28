/**
 * The part of a model chain that does not touch a provider: reading config,
 * naming members, ordering them, deciding when an attempt counts as a failure.
 *
 * Kept free of pi types so it runs under `node --test` with no runtime.
 */

export const PROVIDER = "chain";
export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 30_000;
export const DEFAULT_COOLDOWN_MS = 60_000;
export const MAX_COOLDOWN_MS = 30 * 60_000;

/** pi's thinking levels, as the closed set a `:level` suffix may name. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface Member {
  provider: string;
  modelId: string;
  /** Thinking level to request for this member, when the reference names one. */
  thinkingLevel?: ThinkingLevel;
}

export interface ChainConfig {
  members: Member[];
  /** Give up on a member that produces nothing within this many ms. */
  firstTokenTimeoutMs: number;
  /** How long a failed member stays at the back of the order. */
  cooldownMs: number;
}

export function parseMember(value: unknown): Member | undefined {
  if (typeof value !== "string") return undefined;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return undefined;
  const provider = value.slice(0, slash);
  const rest = value.slice(slash + 1);
  const colon = rest.lastIndexOf(":");
  if (colon > 0) {
    const level = rest.slice(colon + 1).toLowerCase();
    const normalized = level.toLowerCase();
    // Normalized, because pi's level set is lower-case while a config may not be.
    if (isThinkingLevel(normalized)) {
      return { provider, modelId: rest.slice(0, colon), thinkingLevel: normalized };
    }
  }
  return { provider, modelId: rest };
}

/** `provider/modelId`, the key cooldowns and error messages use. */
function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

export function memberKey(member: Member): string {
  return `${member.provider}/${member.modelId}`;
}

export function parseChain(value: unknown, fallback: ChainConfig): ChainConfig | undefined {
  const raw = Array.isArray(value) ? { members: value } : value;
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const members = (Array.isArray(record.members) ? record.members : []).map(parseMember).filter((m) => m !== undefined);
  if (members.length === 0) return undefined;
  return {
    members,
    firstTokenTimeoutMs: positiveNumber(record.firstTokenTimeoutMs, fallback.firstTokenTimeoutMs),
    cooldownMs: positiveNumber(record.cooldownMs, fallback.cooldownMs),
  };
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export interface Cooldown {
  /** When this member becomes eligible again. */
  until: number;
  /** Consecutive failures, for the doubling backoff. */
  failures: number;
}

export class CooldownClock {
  private entries = new Map<string, Cooldown>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  isCooled(key: string): boolean {
    return (this.entries.get(key)?.until ?? 0) > this.now();
  }

  recordFailure(key: string, baseCooldownMs: number): Cooldown {
    const failures = (this.entries.get(key)?.failures ?? 0) + 1;
    const cooldown = { failures, until: this.now() + Math.min(baseCooldownMs * 2 ** (failures - 1), MAX_COOLDOWN_MS) };
    this.entries.set(key, cooldown);
    return cooldown;
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  remaining(key: string): number {
    return Math.max(0, (this.entries.get(key)?.until ?? 0) - this.now());
  }
}

/** Cooled members go last rather than out: a chain that starves is worse than one that retries. */
export function orderMembers<T>(members: T[], isCooled: (member: T) => boolean): T[] {
  return [...members.filter((member) => !isCooled(member)), ...members.filter(isCooled)];
}

/**
 * A member that produced no content before failing is a cold failure: the next
 * member can try without duplicating anything already in the transcript.
 */
export function isColdFailure(stopReason: string | undefined, producedOutput: boolean): boolean {
  return stopReason === "error" && !producedOutput;
}
