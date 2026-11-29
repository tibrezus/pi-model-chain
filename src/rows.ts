/**
 * How a chain becomes a model row: which members count, and what limits the
 * row advertises. Kept free of pi's runtime so the ordering bug that motivated
 * it (#3) can be reproduced with a fake registry and no provider.
 *
 * The rule that matters: a row advertises the limits of the members that
 * resolve *now*. Pi budgets context and compaction from the row's
 * `contextWindow`, so a row that claims the placeholder while a member with a
 * larger window exists makes a session compact far too early.
 */

import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { memberKey, type ChainConfig, type Member } from "./chain.ts";

/** The minimum a caller needs from pi's registry to build a row. */
export interface MemberLookup {
  find(provider: string, modelId: string): Model<Api> | undefined;
}

/** Limits a chain falls back to while no member resolves; conservative on purpose. */
export const PLACEHOLDER_LIMITS = { contextWindow: 128_000, maxTokens: 16_384 } as const;

export function findMember(member: Member, lookup: MemberLookup): Model<Api> | undefined {
  return lookup.find(member.provider, member.modelId);
}

export function resolvedMembers(chain: ChainConfig, lookup: MemberLookup): Model<Api>[] {
  return chain.members.flatMap((member) => findMember(member, lookup) ?? []);
}

/** Every member's limits must hold, since any of them may answer. */
export function chainModel(name: string, members: Model<Api>[]): ProviderModelConfig {
  const first = members[0]!;
  const levels = new Set(members.flatMap(getSupportedThinkingLevels));
  return {
    id: name,
    name,
    input: first.input.filter((modality) => members.every((member) => member.input.includes(modality))),
    cost: first.cost,
    reasoning: members.some((member) => member.reasoning),
    // pi only offers a level the model maps, so members that support it are mapped.
    thinkingLevelMap: Object.fromEntries([...levels].map((level) => [level, level])),
    contextWindow: Math.min(...members.map((member) => member.contextWindow)),
    maxTokens: Math.min(...members.map((member) => member.maxTokens)),
  };
}

/** Stands in while no member resolves, so a configured chain name still exists to select. */
export function pendingModel(name: string): ProviderModelConfig {
  return {
    id: name,
    name,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: PLACEHOLDER_LIMITS.contextWindow,
    maxTokens: PLACEHOLDER_LIMITS.maxTokens,
  };
}

/** The row for one chain: real limits when any member resolves, the placeholder when none does. */
export function rowFor(name: string, chain: ChainConfig, lookup: MemberLookup): ProviderModelConfig {
  const members = resolvedMembers(chain, lookup);
  return members.length > 0 ? chainModel(name, members) : pendingModel(name);
}

/** Every chain's row, in configuration order. */
export function rowsFor(chains: Map<string, ChainConfig>, lookup: MemberLookup): ProviderModelConfig[] {
  return [...chains].map(([name, chain]) => rowFor(name, chain, lookup));
}

/** Members no lookup could resolve, for the warning a session is told about. */
export function missingMembers(chains: Map<string, ChainConfig>, lookup: MemberLookup): string[] {
  return [...chains.values()]
    .flatMap((chain) => chain.members)
    .filter((member) => !findMember(member, lookup))
    .map(memberKey);
}

/** The fields of a chain row the convergence tests read. */
export interface Row {
  id: string;
  contextWindow: number;
}
