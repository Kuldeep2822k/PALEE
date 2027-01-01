/**
 * One provider call with a per-request cancellation scope (#636, AC#6).
 *
 * `config test-connection` is the only provider caller in the CLI today, and the
 * interactive consumers (#636's actual audience) will be the next ones. The
 * composition — scope, provider, one call, dispose — lives here so no caller has to
 * rediscover the rule that the signal is bound at construction and therefore lives
 * for exactly one request.
 */

import type { Readable } from 'node:stream';
import {
  OpenAICompatibleProvider,
  type ChatReply,
  type ProviderOptions,
  type ProviderSettings,
  resolveProviderSettings,
} from '../ai/provider';
import type { PaleeConfig } from '../types/config';
import { requestAbortScope, type RequestAbortScope } from './request-abort';

/** The result of one probe call. */
export interface ProbeResult {
  reply: ChatReply;
  elapsedMs: number;
  endpoint: string;
  model: string;
}

/**
 * Sends the shortest possible prompt and returns the reply.
 *
 * @param settingsOrConfig - Either already-resolved settings or a config object.
 * @param options - Adapter options; `signal` overrides the internally created scope.
 * `stdin` is an internal test seam forwarded to {@link requestAbortScope} and is
 * stripped before the adapter is constructed.
 * @throws {@link ProviderError} exactly as the adapter classifies it — a cancellation
 * arrives as `kind: 'network'` with a "cancelled" message, never as a timeout.
 */
export async function probeProvider(
  settingsOrConfig: ProviderSettings | PaleeConfig,
  options: ProviderOptions & { stdin?: Readable | null } = {}
): Promise<ProbeResult> {
  const settings =
    'baseUrl' in settingsOrConfig && 'keySource' in settingsOrConfig
      ? (settingsOrConfig as ProviderSettings)
      : resolveProviderSettings(settingsOrConfig as PaleeConfig, options.env);

  // A caller that brings its own signal owns it; otherwise this call owns one, and
  // disposal must happen even on failure so a later ctrl-c is not swallowed.
  let { signal } = options;
  let ownedScope: RequestAbortScope | undefined;
  if (signal === undefined) {
    ownedScope = requestAbortScope(options);
    signal = ownedScope.signal;
  }
  try {
    // Read declared properties directly so prototype getters work too.
    const { transport, timeoutMs } = options;
    const providerOptions: ProviderOptions = {
      signal,
      ...(transport !== undefined && { transport }),
      ...(timeoutMs !== undefined && { timeoutMs }),
      // One transport try: this check has always been a single 30 s budget, and three
      // fresh budgets plus backoff would turn a diagnostic into a ~91 s wait.
      retry: { ...options.retry, maxTransportTries: 1 },
    };
    // The constructor re-validates hand-built settings and can throw, so it lives
    // inside the try: a scope created before it would otherwise keep its signal
    // listeners installed and swallow every later ctrl-c.
    const provider = new OpenAICompatibleProvider(settings, providerOptions);
    if (ownedScope) await ownedScope.ready;

    // Keep the same minimal wire shape as preflight. Some providers reject
    // optional sampling parameters even for a one-word reply.
    const startedAt = performance.now();
    const reply = await provider.complete({
      messages: [{ role: 'user', content: 'Reply with exactly the word OK.' }],
    });
    return {
      reply,
      elapsedMs: performance.now() - startedAt,
      endpoint: provider.url,
      model: provider.model,
    };
  } finally {
    ownedScope?.dispose();
  }
}
