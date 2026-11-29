/**
 * The order in which a session's chain rows become real: placeholders, then
 * the registry refresh, then rows resolved against the settled registry.
 *
 * Extracted because that order is the whole of fix #3 and nothing else could
 * test it. pi's `registerProvider` rebuilds the rows an extension reads
 * asynchronously; resolving members in the same tick as the registration sees
 * nothing and yields the placeholder. A subagent resolves its `model:` at its
 * own startup, so it would be budgeted for the placeholder's 128K on a model
 * with four times that window and compact far too early.
 */

import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ChainConfig } from "./chain.ts";
import { missingMembers, type MemberLookup, rowsFor } from "./rows.ts";

/** The one thing the caller does with rows: hand them to pi as the chain provider's models. */
export interface RowSink {
  registerProvider(name: string, models: ProviderModelConfig[]): void;
}

export interface Registry extends MemberLookup {
  refresh(options?: { providers?: string[] }): Promise<unknown>;
}

/**
 * Publish placeholder rows, await the refresh, resolve the real rows against
 * the settled registry, publish them, and refresh once more.
 *
 * The trailing refresh is not redundant and is the subtlety of fix #3. pi's
 * `registerProvider` composes the provider from the config an extension hands
 * it and rebuilds the rows asynchronously; `refresh({ providers })` rebuilds
 * them synchronously. So the first refresh is what lets the members be found,
 * and the second is what makes the rows computed from them take effect -
 * publishing them last would otherwise leave the registry serving whatever the
 * registration's own pending rebuild produces. The registry must settle after
 * the last write to it.
 */
export async function publishChainRows(
  chains: Map<string, ChainConfig>,
  registry: Registry,
  provider: string,
  sink: RowSink,
): Promise<string[]> {
  // Placeholders first: a configured name must exist to select even if none of
  // its members ever resolve.
  sink.registerProvider(provider, rowsFor(chains, { find: () => undefined }));
  await registry.refresh({ providers: [provider] });
  // The registry now reports what the refresh settled, so the real rows can be
  // resolved; publishing them re-arms a rebuild, which the final refresh lands.
  sink.registerProvider(provider, rowsFor(chains, registry));
  await registry.refresh({ providers: [provider] });
  return missingMembers(chains, registry);
}
