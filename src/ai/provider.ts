/**
 * AI Provider Abstraction (#24)
 *
 * The only place in `src/` that opens a network socket. Everything else in PALEE is
 * deterministic and offline (INV-29), and that boundary is held by
 * `test/ai-network-boundary.test.ts`, which fails if a `fetch`, `http.request` or `dns`
 * call appears anywhere outside this module. A comment cannot keep INV-29 true; a test can.
 *
 * One adapter exists — OpenAI-compatible chat completions — because the spec defers
 * native Anthropic to Phase 3 (`planning/palee_cli_spec.md` Decision 2: "the tool-calling
 * contract is identical and adding a second provider adapter mid-build adds risk"). #24
 * also asks for capability *detection*; that is not implemented and is not claimed here.
 * What is fixed are this adapter's own facts: it does not stream, and it never sends a
 * tool or function definition (INV-37).
 */

import { PaleeConfig } from '../types';
import { TERMINAL_ACTIVE_CHARACTERS } from '../text-safety';

/** Why a provider call failed, so the CLI maps it through `exitCodeFor()` exactly once. */
export type ProviderErrorKind = 'config' | 'network' | 'provider' | 'schema';

/**
 * A provider failure that carries its classification and, when there was one, the HTTP status.
 *
 * @remarks
 * Both survive every path. The retry branch used to relabel any second failure as
 * `network`, which turned a `401` into an I/O error and dropped the status a caller
 * would need to tell "bad credential" from "endpoint unreachable".
 */
export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  /** Absent when there was no HTTP status (config, network, or schema failure). */
  readonly status?: number;
  /**
   * False when sending the same request again cannot help.
   *
   * @remarks
   * A size-limit refusal happens after the client already read and rejected the body,
   * yet it carries the upstream status — so without this flag the retry policy sees a
   * 429/503 and re-sends the prompt and credential to the same endpoint for a decision
   * the server never made.
   */
  readonly retryable: boolean;
  /**
   * The request field the endpoint named when it refused one, or absent.
   *
   * @remarks
   * Classified from the capped response body before the diagnostic is truncated, so a long
   * message cannot hide the field name from the breaker's recovery evidence.
   */
  readonly refusedField?: string;

  constructor(
    kind: ProviderErrorKind,
    message: string,
    status?: number,
    retryable = true,
    refusedField?: string
  ) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.retryable = retryable;
    if (status !== undefined) this.status = status;
    if (refusedField !== undefined) this.refusedField = refusedField;
  }
}

/** One turn of a chat conversation. */
export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** What the caller asked the model for. */
export interface ChatRequest {
  messages: ChatTurn[];
  /**
   * Require the reply to be one complete JSON document.
   *
   * @remarks
   * When set and no message mentions JSON, a system turn is added for the caller: an
   * OpenAI-compatible endpoint answers `response_format: json_object` with HTTP 400
   * unless the word "json" appears in the messages, so the requirement is satisfied
   * rather than trusted to whoever wrote the prompt.
   */
  expectJson?: boolean;
  temperature?: number;
  /**
   * Sent as `max_tokens`, which newer OpenAI reasoning models reject in favour of
   * `max_completion_tokens`. Leave unset unless the target deployment accepts it.
   */
  maxTokens?: number;
}

/** Token accounting, when the gateway reports it. */
export interface UsageCounts {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** The provider's answer. */
export interface ChatReply {
  text: string;
  /** Present only when `expectJson` was set and the text parsed as JSON. */
  json?: unknown;
  usage?: UsageCounts;
}

/**
 * The seam every network call goes through.
 *
 * @remarks
 * No test in this repository may reach an external host, so the transport is injected
 * instead of hardcoded to the global `fetch`. This is what makes URL building, header
 * assembly, redirect refusal, retry counting and redaction testable rather than assumed.
 */
export type Transport = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Where the credential came from, so a user is told which one is in play.
 * `none` is legal: a loopback server may need no key.
 */
export type KeySource = 'env' | 'config' | 'none';

/** Connection settings, resolved from config and environment. */
export interface ProviderSettings {
  baseUrl: string;
  model: string;
  /** Absent when no credential is configured (a loopback server may need none). */
  apiKey?: string;
  keySource: KeySource;
  /** Absent when no provider name was configured. */
  providerName?: string;
}

/** Knobs for the transient-failure policy. Injected in tests so nothing waits. */
export interface RetryPolicyOptions {
  /** Sleeps between transport tries. Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Full-jitter source. Defaults to `Math.random`. */
  random?: () => number;
  /** Round trips in one attempt(): the initial try plus retries. Default 3. */
  maxTransportTries?: number;
  /** Consecutive transient failures that open the breaker. Default 3. */
  breakerThreshold?: number;
  /** How long the breaker stays open before one trial request. Default 1000 ms. */
  breakerCooldownMs?: number;
  /** Clock for the breaker cooldown, injectable so tests never wait. */
  now?: () => number;
}

/** Options for one provider instance. */
export interface ProviderOptions {
  transport?: Transport;
  /** Overrides the transient 429/503 policy. Tests inject `sleep` and `random`. */
  retry?: RetryPolicyOptions;
  /** Wall-clock budget for a single request. Default {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Environment the credential override is read from. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * Cancels an in-flight request. A long audit run needs this: without it, ctrl-c still
   * waits out `timeoutMs` for every request already sent.
   */
  signal?: AbortSignal;
}

/** No request waits forever, and a local model on a loaded laptop is not a fast API. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Round trips in one attempt(): the initial try plus two retries. */
export const DEFAULT_MAX_TRANSPORT_TRIES = 3;

/** Full-jitter ceiling for try `n`: `random() * BASE * 2^n`. */
export const RETRY_BASE_DELAY_MS = 250;

/** Consecutive transient failures that stop the client from hammering the endpoint. */
export const DEFAULT_BREAKER_THRESHOLD = 3;

/** How long the breaker stays open before it allows a single trial request. */
export const DEFAULT_BREAKER_COOLDOWN_MS = 1_000;

/**
 * Full-jitter backoff: the delay is drawn uniformly from `[0, ceiling)`, so one
 * client cannot re-synchronise every retry it just made with the same provider.
 */
export function fullJitterDelay(tryIndex: number, random: () => number): number {
  return Math.round(random() * RETRY_BASE_DELAY_MS * 2 ** tryIndex);
}

/** A JSON-mode request that came back a retryable HTTP 400: the endpoint may refuse `response_format`. */
function isRetryable400(err: unknown): boolean {
  return (
    err instanceof ProviderError &&
    err.kind === 'provider' &&
    err.status === 400 &&
    err.retryable
  );
}

/**
 * Names `response_format` when a 400 says that field was refused.
 *
 * @param body - The whole capped response body
 * @returns `'response_format'` when the refusal is about that field, otherwise `undefined`
 *
 * @remarks
 * Parsed before anything is matched, so a structured `param` is decoded (`response\u005fformat`
 * is the same field) and wins outright: `{"param":"model","message":"… response_format …"}`
 * is a refusal of the model. For a JSON body without a `param`, only its message is judged —
 * capability metadata elsewhere in the payload is not a refusal. Plain-text bodies fall back
 * to a rejection phrase in the same clause as the field name.
 */
function refusedField(body: string): string | undefined {
  let parsedParam: string | undefined;
  let parsedMessage: string | undefined;
  let isJson = false;
  try {
    const parsed: unknown = JSON.parse(body);
    // Any parseable body is JSON, arrays and bare strings included: the raw text is only
    // evidence for a body that is not JSON at all.
    isJson = true;
    // `"response_format is not supported"` — a JSON string body carries its message itself.
    if (typeof parsed === 'string') parsedMessage = parsed;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const nested =
        record.error !== null && typeof record.error === 'object'
          ? (record.error as Record<string, unknown>)
          : undefined;
      if (typeof record.error === 'string') parsedMessage = record.error;
      const param = nested?.param ?? record.param;
      if (typeof param === 'string') parsedParam = param;
      const message = nested?.message ?? record.message;
      if (typeof message === 'string') parsedMessage = message;
    }
  } catch {
    // Plain-text error: the wording test below is the only evidence.
  }
  if (parsedParam !== undefined) return /^response_format$/i.test(parsedParam) ? 'response_format' : undefined;
  // A parsed body is judged only by the message it carries — an error string included. Its
  // other fields (a capability table, say) are not a refusal, so they are never scanned.
  const evidence = isJson ? parsedMessage : body;
  if (evidence === undefined || !/response_format/i.test(evidence)) return undefined;
  const rejection = '(?:not supported|not support|unsupported|unrecognized|invalid|not allowed)';
  const sameClause = new RegExp(
    `response_format[^;.]{0,40}${rejection}|${rejection}[^;.]{0,40}response_format`,
    'i'
  );
  return sameClause.test(evidence) ? 'response_format' : undefined;
}

/** A 429/503 is the provider asking for a later try, not a terminal refusal. */
function isTransientFailure(err: unknown): boolean {
  return (
    err instanceof ProviderError &&
    err.kind === 'provider' &&
    err.retryable &&
    (err.status === 429 || err.status === 503)
  );
}

/** The environment variable that supplies the credential without touching disk. */
export const API_KEY_ENV = 'PALEE_API_KEY';

/** Bound on what this client will read from a foreign endpoint. */
export const MAX_RESPONSE_BYTES = 256 * 1024;

/** Longest foreign text that reaches an error message. */
export const MAX_MESSAGE_CHARS = 300;

/** Used only when no model is configured; matches the spec's recommended free tier. */
export const DEFAULT_MODEL = 'nemotron-3-ultra-free';

/**
 * Provider names this build cannot serve.
 *
 * @remarks
 * Everything else is treated as OpenAI-compatible, which is right for the endpoints the
 * docs recommend and for vendors exposing a compatibility layer. `anthropic` is refused
 * rather than spoken to with the wrong protocol — that failure would otherwise read to
 * the user as a bad credential.
 */
const DEFERRED_PROVIDERS = new Set(['anthropic']);

/**
 * Drops a trailing root-label dot from a hostname.
 *
 * @param hostname - A `URL.hostname` value
 * @returns The same host without the FQDN root label
 *
 * @remarks
 * `new URL('https://metadata.google.internal./').hostname` is `metadata.google.internal.`
 * — the absolute spelling of the same host, which is what the URL parser keeps when the
 * caller wrote the root label. Both rules below decide by comparing spellings rather than
 * by resolving names, so the dot has to be folded away once, here, instead of being
 * remembered at each suffix test. Without it the `.internal` refusal is one character
 * wide open (#565 P1-05).
 */
function withoutRootDot(hostname: string): string {
  return hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
}

/**
 * True only for hosts that cannot leave the machine.
 *
 * @param hostname - A `URL.hostname` value (lowercased, brackets removed)
 * @returns Whether plain HTTP is acceptable for it
 *
 * @remarks
 * The value arriving here has already been through the URL parser, which is the point:
 * every numeric IPv4 spelling it accepts — `127.1`, `0x7f000001`, `017700000001`,
 * `2130706433` — arrives as `127.0.0.1`, so this rule and the eventual connection cannot
 * disagree about which host they mean. Name forms are refused rather than looked up.
 * That is deliberately conservative: `127.0.0.1.nip.io` really does resolve to loopback
 * and `anything.localhost` does on some platforms, but deciding a clear-text permission
 * on what a resolver will say later is not a check this client can make, and `0.0.0.0`
 * (what a bare `0` parses to) is a bind address, not a loopback one.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = withoutRootDot(hostname.toLowerCase()).replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  return /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Prepares text that came from outside this process for use in a message.
 *
 * @param secret - The credential, when one is configured
 * @param text - Foreign text: a response body, an exception message, anything
 * @returns Redacted, control-character-free, length-bounded text
 *
 * @remarks
 * The order is the whole point. Redaction runs **before** truncation: slice first and a
 * key straddling the cut survives as a fragment that no later `split(secret)` can match.
 * Control characters are stripped next — an ANSI escape is not whitespace, so
 * collapsing whitespace alone still lets a provider body forge terminal output and
 * cursor moves (INV-30). Finally the length bound.
 *
 * Two spellings of the credential are masked. Foreign text is usually JSON — the raw
 * response body, a serialized error envelope — and inside a JSON string literal
 * `JSON.stringify` spells `"` as `\"` and `\` as `\\`, both of which `isSendable` permits
 * in a key: the same fact the parsed-reply masking in `OpenAICompatibleProvider` records.
 * A body quoting the key back inside its `message` field carries only the escaped
 * spelling, so a raw-spelling match alone would print the key with the very error that
 * reports it (#565 P3-04). The escaped spelling is masked first: it is the longer of the
 * two and contains the raw one as a prefix when the key ends in backslashes, and masking
 * the raw spelling first would strand that fragment of the escaped occurrence.
 */
export function describeForeignText(secret: string | undefined, text: string): string {
  let masked = text;
  if (secret && secret.length > 0) {
    // `JSON.stringify` returns a quoted literal for every string, so the slice drops
    // exactly the delimiters and leaves the spelling a JSON body would carry.
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) masked = masked.split(escaped).join('***');
    masked = masked.split(secret).join('***');
  }
  const printable = masked
    // The same class the CLI display layer uses; `?` keeps the byte visible in
    // a message instead of silently shortening the text around it (INV-30).
    .replace(TERMINAL_ACTIVE_CHARACTERS, '?')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  return printable.length > MAX_MESSAGE_CHARS ? `${printable.slice(0, MAX_MESSAGE_CHARS)}…` : printable;
}

/** The IPv4 rules, applied to a dotted-quad string. Never by name prefix. */
function isReservedIPv4(host: string): boolean {
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!quad) return false;
  const first = Number(quad[1]);
  if (first === 0) return true;
  if (first === 169 && Number(quad[2]) === 254) return true;
  // Alibaba Cloud serves its instance metadata at a routable-looking address
  // rather than the link-local one, so the same "surprising metadata target"
  // rationale that refuses 169.254.169.254 refuses it too. The broader RFC1918
  // and CGNAT ranges stay permitted on purpose: a provider on the LAN is a
  // legitimate bring-your-own-endpoint, exactly like a loopback one.
  if (host === '100.100.100.200') return true;
  return first >= 224;
}

/** The number of 16-bit groups in an IPv6 address. */
const IPV6_GROUP_COUNT = 8;

/**
 * Expands an IPv6 literal into its eight canonical hextets, or `undefined` if it is not one.
 *
 * @param bare - An IPv6 host with its brackets already removed
 *
 * @remarks
 * The embedded address cannot be read off the spelling a caller types, and not off Node's
 * compressed serialisation either: `64:ff9b::808` and `64:ff9b::8:8` are different
 * addresses, because the run `::` replaced decides which hextet is which. Expansion makes
 * the position of every group explicit before a prefix rule reads it.
 */
function expandIPv6(bare: string): string | undefined {
  const halves = bare.split('::');
  if (halves.length > 2) return undefined;
  const parseGroups = (text: string | undefined): string[] | undefined => {
    if (text === undefined || text === '') return [];
    const groups: string[] = [];
    for (const group of text.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
      groups.push(Number.parseInt(group, 16).toString(16));
    }
    return groups;
  };
  const head = parseGroups(halves[0]);
  if (head === undefined) return undefined;
  if (halves.length === 1) {
    return head.length === IPV6_GROUP_COUNT ? head.join(':') : undefined;
  }
  const tail = parseGroups(halves[1]);
  if (tail === undefined) return undefined;
  const missing = IPV6_GROUP_COUNT - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...Array<string>(missing).fill('0'), ...tail].join(':');
}

/** The dotted quad for the high and low 16-bit halves of an IPv4 address. */
function quadFromNumbers(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

/** The dotted quad held by the first two capture groups of `match`, if it matched. */
function quadFromMatch(match: RegExpExecArray | null): string | undefined {
  if (match === null) return undefined;
  // A match fills both capture groups, but the type system cannot know that; fail
  // explicitly rather than parsing an undefined value.
  const hiText = match[1];
  const loText = match[2];
  if (hiText === undefined || loText === undefined) return undefined;
  return quadFromNumbers(Number.parseInt(hiText, 16), Number.parseInt(loText, 16));
}

/**
 * The IPv4 addresses an IPv6 literal encodes, if it is a translation form.
 *
 * @param bare - An IPv6 host with its brackets already removed
 * @returns The dotted quads the literal stands for, or an empty list
 *
 * @remarks
 * Four prefix families carry an IPv4 address in a fixed position, and all of them are
 * judged by the IPv4 rules rather than by their IPv6 spelling:
 *
 * - IPv4-mapped `::ffff:0:0/96` and NAT64 `64:ff9b::/96` carry it in the last 32 bits;
 * - 6to4 `2002::/16` carries its gateway in the next 32 bits;
 * - Teredo `2001::/32` carries two — its server in bits 32-63 and its client in bits
 *   96-127, the latter bitwise-inverted (RFC 4380).
 *
 * The mapped family was the only one implemented, so an encoded metadata address in any
 * of the other three prefixes passed as an ordinary IPv6 host.
 */
function embeddedIPv4s(bare: string): string[] {
  const groups = expandIPv6(bare);
  if (groups === undefined) return [];

  const quads: string[] = [];
  const mapped = quadFromMatch(/^0:0:0:0:0:ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(groups));
  if (mapped !== undefined) quads.push(mapped);
  const nat64 = quadFromMatch(/^64:ff9b:0:0:0:0:([0-9a-f]+):([0-9a-f]+)$/.exec(groups));
  if (nat64 !== undefined) quads.push(nat64);
  const sixToFour = quadFromMatch(/^2002:([0-9a-f]+):([0-9a-f]+):/.exec(groups));
  if (sixToFour !== undefined) quads.push(sixToFour);

  const teredoServer = quadFromMatch(/^2001:0:([0-9a-f]+):([0-9a-f]+):/.exec(groups));
  if (teredoServer !== undefined) quads.push(teredoServer);
  const teredoClient = /^2001:0:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+:[0-9a-f]+:([0-9a-f]+):([0-9a-f]+)$/.exec(groups);
  if (teredoClient !== null) {
    const hiText = teredoClient[1];
    const loText = teredoClient[2];
    if (hiText !== undefined && loText !== undefined) {
      quads.push(quadFromNumbers(Number.parseInt(hiText, 16) ^ 0xffff, Number.parseInt(loText, 16) ^ 0xffff));
    }
  }
  return quads;
}

/**
 * True for address ranges that are never a provider endpoint.
 *
 * @param hostname - A `URL.hostname` value
 * @returns Whether the host must be refused whatever scheme it was configured with
 *
 * @remarks
 * A reviewer flagged this module's URL as an SSRF surface. An *allowlist* would break the
 * feature — the spec's whole premise is "bring your own OpenAI-compatible endpoint", and
 * the value being read is the user's own config, not an attacker's request. The part of
 * that concern worth honouring in code is the surprising target: a base URL that points at
 * link-local space reaches the cloud metadata service (`169.254.169.254`), and nothing
 * legitimate lives at the unspecified or multicast addresses. Those are refused outright,
 * over https included, so a mistyped or planted endpoint cannot turn a `test-connection`
 * into a probe of the host's own network.
 *
 * IPv6 is decided on the canonical hextet prefixes the serializer produces: link-local is
 * `fe80::/10`, which spans `fe80` through `febf` — not merely the `fe80` literal — while
 * `fec0` (the retired site-local range) stays outside the refusal. `fc00::/7` and
 * `ff00::/8` are unique-local and multicast. The translation prefixes are unwrapped and
 * judged by the IPv4 rules, so `[::ffff:a9fe:a9fe]`, `[64:ff9b::a9fe:a9fe]`,
 * `[2002:a9fe:a9fe::]` and Teredo's server or client field are the metadata address they
 * encode. `::1` is exempt: it is loopback, and permitting it is what makes a local provider
 * on IPv6 usable over http.
 */
export function isReservedHost(hostname: string): boolean {
  const host = withoutRootDot(hostname.toLowerCase());
  if (host.startsWith('[')) {
    const bare = host.slice(1, -1);
    if (bare === '::') return true;
    if (bare === '::1') return false;
    const embedded = embeddedIPv4s(bare);
    if (embedded.length > 0) return embedded.some(isReservedIPv4);
    return /^fe[89ab]/.test(bare) || /^f[cd]/.test(bare) || /^ff/.test(bare);
  }
  // Matched by address shape, never by the start of a DNS name: `169.254.example.com` is a
  // hostname someone owns, `169.254.169.254` is the metadata service.
  if (isReservedIPv4(host)) return true;
  // RFC 6762 special-use suffix: cloud and corporate metadata endpoints are named, not just
  // numbered (`metadata.google.internal`).
  return host.endsWith('.internal');
}

/**
 * Validates a provider endpoint and returns it parsed.
 *
 * @param raw - The configured base URL
 * @returns The parsed URL, free of credentials, query and fragment
 * @throws {ProviderError} `kind: 'config'` for any rejected shape
 *
 * @remarks
 * This is the single rule for what a base URL may be. `palee config set-base-url` and
 * every request path go through it, so a stored value cannot pass one gate and fail the
 * other, and the same refusal cannot carry two different exit codes. Plain HTTP is
 * allowed only for a loopback host, because that request carries a bearer token.
 */
export function normalizeProviderEndpoint(raw: string): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(raw);
  } catch {
    throw new ProviderError('config', `Provider base URL is not a valid URL: ${describeForeignText(undefined, raw)}`);
  }
  if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
    throw new ProviderError('config', `Provider base URL must be http or https, got ${endpoint.protocol}`);
  }
  if (isReservedHost(endpoint.hostname)) {
    throw new ProviderError(
      'config',
      `Provider base URL points at ${describeForeignText(undefined, endpoint.host)}, which is reserved ` +
        'address space (link-local, unspecified or multicast) — the cloud metadata service lives there, ' +
        'and no provider endpoint does.'
    );
  }
  if (endpoint.protocol === 'http:' && !isLoopbackHost(endpoint.hostname)) {
    throw new ProviderError(
      'config',
      `Refusing plain HTTP to ${describeForeignText(undefined, endpoint.host)}: the bearer token would ` +
        'travel in clear text. Use https, or point at a loopback address.'
    );
  }
  if (endpoint.username || endpoint.password) {
    throw new ProviderError(
      'config',
      'Provider base URL must not embed a username or password; set the credential with palee config set-api-key'
    );
  }
  if (endpoint.search || endpoint.hash) {
    throw new ProviderError(
      'config',
      'Provider base URL must not carry a query string or fragment; a key belongs in palee config set-api-key'
    );
  }
  return endpoint;
}

/** Appends the chat-completions path without doubling it or losing the configured prefix. */
function completionsUrl(endpoint: URL): string {
  const base = new URL(endpoint.toString());
  const path = base.pathname.replace(/\/+$/, '');
  base.pathname = /\/chat\/completions$/.test(path) ? path : `${path}/chat/completions`;
  base.search = '';
  base.hash = '';
  return base.toString();
}

/**
 * Resolves the settings a provider call should use.
 *
 * @param config - The loaded `PaleeConfig`
 * @param env - Environment for the credential override (default `process.env`)
 * @returns Resolved settings, with the endpoint already validated
 * @throws {ProviderError} `kind: 'config'`
 *
 * @remarks
 * `PALEE_API_KEY` outranks the stored key, so a user who never wants the secret on disk
 * has a supported route to that, and CI can inject one without writing a config file.
 * Which source won is reported through `keySource`; a whitespace-only environment value
 * counts as unset rather than as a blank credential.
 */
export function resolveProviderSettings(
  config: PaleeConfig,
  env: Record<string, string | undefined> = process.env
): ProviderSettings {
  if (!config.baseUrl) {
    throw new ProviderError('config', 'No provider endpoint configured. Run: palee config set-base-url <url>');
  }
  const endpoint = normalizeProviderEndpoint(config.baseUrl);

  if (config.model && !isSendable(config.model)) {
    throw new ProviderError('config', 'Model name contains characters that cannot be sent to a provider');
  }
  const providerName = config.aiProvider?.trim();
  if (providerName && DEFERRED_PROVIDERS.has(providerName.toLowerCase())) {
    throw new ProviderError(
      'config',
      `Provider "${providerName}" is not supported yet: native Anthropic is Phase 3. ` +
        'Configure an OpenAI-compatible endpoint instead.'
    );
  }

  const fromEnv = env[API_KEY_ENV]?.trim();
  const apiKey = fromEnv || config.apiKey;

  return {
    baseUrl: endpoint.origin + endpoint.pathname.replace(/\/+$/, ''),
    model: config.model?.trim() || DEFAULT_MODEL,
    keySource: fromEnv ? 'env' : config.apiKey ? 'config' : 'none',
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(providerName !== undefined ? { providerName } : {}),
  };
}

/** Printable ASCII only: a control character in a field that reaches a wire or a log is a forgery vector. */
export function isSendable(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value);
}

/** Adds the JSON instruction the wire format requires, unless the prompt already says it. */
function messagesFor(request: ChatRequest): ChatTurn[] {
  if (!request.expectJson) return request.messages;
  if (request.messages.some((turn) => /json/i.test(turn.content))) return request.messages;
  return [
    { role: 'system', content: 'Respond with a single JSON object and no other text.' },
    ...request.messages,
  ];
}

/**
 * One OpenAI-compatible chat-completions endpoint.
 *
 * @example
 * ```typescript
 * const provider = OpenAICompatibleProvider.forConfig(loadConfig());
 * const reply = await provider.complete({ messages: [{ role: 'user', content: 'ping' }] });
 * ```
 */
export class OpenAICompatibleProvider {
  private readonly transport: Transport;
  private readonly timeoutMs: number;
  /** Absent when the caller supplied no abort signal. */
  private readonly callerSignal?: AbortSignal;
  private readonly requestUrl: string;
  private readonly host: string;
  private readonly retrySleep: (ms: number) => Promise<void>;
  private readonly retryRandom: () => number;
  private readonly retryNow: () => number;
  private readonly maxTransportTries: number;
  private readonly breakerThreshold: number;
  private readonly breakerCooldownMs: number;
  /** Transient failures since the last successful reply, across calls. */
  private consecutiveTransientFailures = 0;
  /** Epoch ms before which no request is sent; 0 when the breaker is closed. */
  private breakerOpenUntil = 0;
  /**
   * True while the single half-open trial is outstanding.
   *
   * @remarks
   * The cooldown ending is not by itself permission to send: without a claim, every
   * caller that arrives between the cooldown expiring and the trial finishing would
   * send its own request to the endpoint that just failed three times. One call owns
   * the trial; the rest are refused until it ends, which is what
   * {@link DEFAULT_BREAKER_COOLDOWN_MS}'s "one trial request" promises.
   */
  private trialInFlight = false;
  /**
   * True while the breaker is in its failed state, so the next admission must be the
   * single trial request.
   *
   * @remarks
   * Kept apart from {@link consecutiveTransientFailures} because that counter is cleared
   * by *any* success, including one from a request admitted before the breaker opened.
   * Such a success says nothing about the trial still in flight, so a half-open state
   * that rode on the counter would let every caller through once the cooldown expired.
   * Only the trial's own success clears this, which is what re-arms the state after a
   * failed trial as well as after the threshold that first opened the breaker.
   */
  private trialRequired = false;
  /**
   * Counts openings of the breaker, so a trial can tell which one it is testing.
   *
   * @remarks
   * A trial is admitted against one cooldown. Another request that was already in flight
   * can fail and open the breaker again while that trial is out; its success then says
   * nothing about the newer opening, which still has to be probed by its own trial. The
   * claim records this number and a success only closes the breaker when the numbers
   * still match.
   */
  private breakerGeneration = 0;

  constructor(
    private readonly settings: ProviderSettings,
    options: ProviderOptions = {}
  ) {
    // Validated here as well as at resolution: a caller that builds settings by hand
    // must not get an unchecked URL into the socket layer.
    const endpoint = normalizeProviderEndpoint(settings.baseUrl);
    this.requestUrl = completionsUrl(endpoint);
    this.host = describeForeignText(settings.apiKey, endpoint.host);
    this.transport = options.transport ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retrySleep =
      options.retry?.sleep ??
      ((ms) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        }));
    this.retryRandom = options.retry?.random ?? Math.random;
    this.retryNow = options.retry?.now ?? Date.now;
    this.maxTransportTries = options.retry?.maxTransportTries ?? DEFAULT_MAX_TRANSPORT_TRIES;
    this.breakerThreshold = options.retry?.breakerThreshold ?? DEFAULT_BREAKER_THRESHOLD;
    this.breakerCooldownMs = options.retry?.breakerCooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS;
    if (options.signal !== undefined) this.callerSignal = options.signal;
  }

  /** Resolves settings from a config object and builds the provider for them. */
  static forConfig(
    config: PaleeConfig,
    options: ProviderOptions = {}
  ): OpenAICompatibleProvider {
    return new OpenAICompatibleProvider(resolveProviderSettings(config, options.env), options);
  }

  /** The exact URL that will be called, so a 404 can be read as a base-URL mistake. */
  get url(): string {
    return this.requestUrl;
  }

  get model(): string {
    return this.settings.model;
  }

  /**
   * Sends one chat completion and returns the assistant's message.
   *
   * @param request - The turns, and whether a JSON document is required
   * @returns The reply text, parsed when `expectJson` was asked for
   * @throws {ProviderError} `config`, `network`, `provider`, or `schema`
   *
   * @remarks
   * With `expectJson` the reply must be one complete JSON document after trimming. A
   * fenced block, an object wrapped in prose, or a regex-extracted `{...}` is never
   * repaired — INV-40 makes recovered JSON a rejection, because a model that could not
   * meet the output contract is exactly the one whose content should not be trusted.
   * INV-39 grants one retry and only one, issued as a fresh request rather than a second
   * parse of the same text.
   *
   * The returned text is redacted for the configured credential. An echo-back gateway
   * would otherwise print the key through the success path, which no `config show`
   * redaction can cover.
   */
  async complete(request: ChatRequest): Promise<ChatReply> {
    let usedRetrySlot = false;
    let first: ChatReply;
    try {
      first = await this.attempt(request);
    } catch (err) {
      // An endpoint that does not implement JSON mode refuses the field with 400.
      // That is the one case where the single INV-39 retry is spent on the format
      // instead of on a parse: no reply ever reached a parser, so there is nothing
      // to re-parse. The retry is rationed — a request gets one or the other.
      if (!request.expectJson || !isRetryable400(err)) throw err;
      usedRetrySlot = true;
      first = await this.attempt(request, true);
    }

    if (!request.expectJson) return this.redeemed(first);

    const parsed = tryParseJson(first.text);
    if (parsed.ok) return { ...this.redeemed(first), json: this.redeemedJson(parsed.value) };

    if (usedRetrySlot) {
      throw new ProviderError(
        'schema',
        `${parsed.reason}. The fallback reply was not used.`
      );
    }

    let second: ChatReply;
    try {
      second = await this.attempt(request);
    } catch (err) {
      if (err instanceof ProviderError) {
        // Keep the second failure's own kind and status: it is the truer report, and a
        // 401 or 429 here must not be laundered into a generic network error.
        throw new ProviderError(
          err.kind,
          `${parsed.reason}; the retry failed instead: ${err.message}`,
          err.status
        );
      }
      throw err;
    }

    const reparsed = tryParseJson(second.text);
    if (reparsed.ok) return { ...this.redeemed(second), json: this.redeemedJson(reparsed.value) };
    throw new ProviderError(
      'schema',
      `${parsed.reason}, and again after one retry: ${reparsed.reason}. The reply was not used.`
    );
  }

  /** Masks the credential in model output; leaves everything else byte-for-byte alone. */
  private redeemed(reply: ChatReply): ChatReply {
    return { ...reply, text: maskSecret(this.settings.apiKey, reply.text) };
  }

  /**
   * Masks the credential inside a parsed JSON reply, so a caller that logs `reply.json`
   * cannot leak a key an echo-back gateway reflected into the body — the same guarantee
   * `redeemed` gives `reply.text`.
   *
   * @remarks
   * The mask is applied to the parsed string values directly, not to a re-serialized
   * blob. `JSON.stringify` escapes `"` and `\`, both of which `isSendable` permits in a
   * key, so masking the serialized text would search for the raw key and miss its escaped
   * spelling — the key would survive in `reply.json` while `reply.text` was clean.
   */
  private redeemedJson(value: unknown): unknown {
    const secret = this.settings.apiKey;
    if (secret === undefined || secret.length === 0) return value;
    return maskJsonValue(secret, value);
  }

  /**
   * One logical request, with the transient-failure policy applied.
   *
   * `sendOnce` is a single round trip; a 429 or 503 is retried here, inside the
   * attempt. The budget is deliberately stated rather than implied: one attempt()
   * makes at most `maxTransportTries` round trips, and `complete()` makes at most
   * two attempts, so one complete() is bounded at 6 tries.
   */
  private async attempt(request: ChatRequest, omitResponseFormat = false): Promise<ChatReply> {
    let trial = this.claimTrial();
    try {
      for (let tryIndex = 0; ; tryIndex += 1) {
        if (tryIndex > 0) {
          // Re-checked before every try, not once per call: a shared instance can have
          // its breaker opened, or its half-open trial taken, while this one waits.
          this.assertBreakerClosed();
          // A retry admitted while the breaker was closed can resume after the cooldown
          // has already expired. It has to own the trial before it sends, or two parked
          // retries both reach the endpoint the breaker was meant to rest.
          if (trial === undefined) trial = this.reserveTrial();
        }
        try {
          const reply = await this.sendOnce(request, omitResponseFormat);
          this.consecutiveTransientFailures = 0;
          // Only the trial that tested the current opening closes the breaker. A trial
          // whose cooldown has been superseded leaves the newer one armed, and clears
          // nothing: its success is no evidence about the opening it never probed.
          if (trial !== undefined && trial === this.breakerGeneration) {
            this.trialRequired = false;
            this.breakerOpenUntil = 0;
          }
          return reply;
        } catch (err) {
          // A request that carried `response_format` and was refused *that field* proves the
          // endpoint answered. The field is classified from the full body, and the failure
          // streak is deliberately left alone: the compatibility resend that follows may
          // still fail, and erasing the evidence of earlier outages would let the next call
          // through. Only a successful trial closes the breaker.
          const refusedTheField =
            err instanceof ProviderError && err.refusedField === 'response_format' && isRetryable400(err);
          if (request.expectJson && !omitResponseFormat && refusedTheField) {
            // The endpoint answered: it refused the JSON field, not the request. When this
            // call owns the trial, that answer establishes recovery, so the opening closes
            // and the streak it was opened for resets — the resend this call gets is then an
            // ordinary request, not a second claim on the trial. An ordinary call's refusal
            // leaves the streak alone: it says nothing about the outage the breaker tracks.
            //
            // Deliberately, the claim is released here rather than carried into that resend:
            // the refusal proved the endpoint answers, so a caller admitted in the window
            // between them is ordinary traffic against a healthy endpoint, not a second
            // probe of a resting one. Carrying the claim across would need the trial handle
            // threaded through complete(), for no containment the 400 has not already given.
            if (trial !== undefined && trial === this.breakerGeneration) {
              this.trialRequired = false;
              this.breakerOpenUntil = 0;
              this.consecutiveTransientFailures = 0;
            }
            throw err;
          }
          if (!isTransientFailure(err)) {
            // A trial that never got an answer — a timeout or a transport failure — leaves
            // the endpoint unproven, so it rests again before the next caller probes. A
            // caller's own cancellation is not evidence about the endpoint and does not.
            if (
              trial !== undefined &&
              err instanceof ProviderError &&
              err.kind === 'network' &&
              this.callerSignal?.aborted !== true
            ) {
              this.openBreaker();
            }
            throw err;
          }
          this.consecutiveTransientFailures += 1;
          if (trial !== undefined) {
            // The trial is one probe of one cooldown, not a request with a retry budget:
            // the endpoint failing it reopens the breaker rather than parking this call
            // and sending again into the same outage.
            this.openBreaker();
            throw err;
          }
          if (this.consecutiveTransientFailures >= this.breakerThreshold) {
            // Open the breaker and report this failure to the caller: the next call
            // fails fast instead of spending its own budget against a dead endpoint.
            this.openBreaker();
            throw err;
          }
          const outOfBudget = tryIndex + 1 >= this.maxTransportTries;
          if (outOfBudget) throw err;
          await this.pauseBetweenTries(fullJitterDelay(tryIndex, this.retryRandom));
        }
      }
    } finally {
      // The trial lasts for the whole attempt, retries included; a caller waiting on
      // the cooldown is let in again once this one has an answer, not before.
      if (trial !== undefined) this.trialInFlight = false;
    }
  }

  /**
   * Claims the right to send one attempt, or throws the documented refusal.
   *
   * @returns The number of the breaker opening this call must test, or `undefined`
   * when it is an ordinary call
   * @throws {ProviderError} `kind: 'network'` while the breaker is open, or while
   * another call already owns the half-open trial
   *
   * @remarks
   * A closed breaker returns immediately: ordinary calls are not serialised against each
   * other. Only the half-open state — the cooldown elapsed while the breaker still
   * requires its trial — is exclusive, and it is exclusive for exactly one request.
   *
   * The foreign-trial check runs before the state check: a call admitted before the
   * breaker opened can succeed and reset the count while the trial is still out, and a
   * count-only gate would then admit the next caller straight past the owner.
   */
  private claimTrial(): number | undefined {
    this.assertBreakerClosed();
    return this.reserveTrial();
  }

  /**
   * Claims the half-open trial when the breaker already requires one.
   *
   * @returns The number of the opening now owned, or `undefined` when ordinary calls
   * are allowed through
   * @throws {ProviderError} `kind: 'network'` when another call already owns it
   *
   * @remarks
   * Called on admission and again when a parked retry resumes. The second caller
   * matters: a retry admitted while the breaker was closed can wait out a backoff
   * longer than the cooldown, so it reaches the half-open state without having
   * claimed anything, and sending there defeats the "one trial request" promise as
   * surely as a fresh call would.
   *
   * The test is {@link trialRequired} first and the count second: the count is the
   * evidence that first opened the breaker, while the flag is the breaker's own state
   * and survives a success that has already reset that evidence.
   */
  private reserveTrial(): number | undefined {
    this.assertNoForeignTrial(false);
    if (!this.trialRequired && this.consecutiveTransientFailures < this.breakerThreshold) {
      return undefined;
    }
    this.trialInFlight = true;
    return this.breakerGeneration;
  }

  /** Opens the breaker: no send until the cooldown expires, then exactly one trial. */
  private openBreaker(): void {
    this.breakerGeneration += 1;
    this.trialRequired = true;
    this.breakerOpenUntil = this.retryNow() + this.breakerCooldownMs;
  }

  /**
   * Refuses a send while another call owns the half-open trial.
   *
   * @param owner - True when this call holds the trial itself
   * @throws {ProviderError} `kind: 'network'` when a foreign trial is outstanding
   *
   * @remarks
   * Called by {@link reserveTrial}, on admission and again when a parked retry
   * resumes: a retry admitted while the breaker was closed parks for a backoff that
   * can outlive the cooldown, and sending after it without this check would race the
   * trial the policy promises is the only request against a recovering endpoint.
   */
  private assertNoForeignTrial(owner: boolean): void {
    if (owner || !this.trialInFlight) return;
    throw new ProviderError(
      'network',
      `The circuit breaker for ${this.host} is open and its recovery trial request is already in flight; ` +
        'not sending a concurrent one. Retry shortly, or use an offline command.'
    );
  }

  /** Throws the documented cooldown failure while the breaker is open. */
  private assertBreakerClosed(): void {
    const remainingOpen = this.breakerOpenUntil - this.retryNow();
    if (remainingOpen <= 0) return;
    throw new ProviderError(
      'network',
      `The circuit breaker for ${this.host} is open after repeated transient failures; ` +
        `not sending another request for ${Math.ceil(remainingOpen)} ms. ` +
        'Retry shortly, or use an offline command.'
    );
  }

  /**
   * Waits out the backoff, but not past a caller abort.
   *
   * @remarks
   * A plain `await sleep()` keeps the user waiting after they have already asked to
   * stop, and then starts one more request against an aborted signal. Racing the wait
   * against the caller's signal ends the call at the moment of interruption.
   */
  private async pauseBetweenTries(ms: number): Promise<void> {
    const signal = this.callerSignal;
    if (signal === undefined) {
      await this.retrySleep(ms);
      return;
    }
    if (signal.aborted) {
      throw new ProviderError(
        'network',
        `Request to ${this.host} was cancelled before it completed.`
      );
    }

    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = (): void => {
        reject(new ProviderError('network', `Request to ${this.host} was cancelled before it completed.`));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      await Promise.race([this.retrySleep(ms), aborted]);
    } finally {
      // Removed on the success path too: a listener left behind would reject a promise
      // nobody is awaiting and surface as an unhandled rejection.
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  /** One HTTP round trip. No retry logic lives here. */
  private async sendOnce(request: ChatRequest, omitResponseFormat = false): Promise<ChatReply> {
    const { apiKey } = this.settings;
    // The model name is checked at resolution; the key is checked here, where it is
    // consumed. A pasted trailing newline or other control character would otherwise go
    // straight into the Authorization header and surface as an opaque transport error.
    if (apiKey !== undefined && !isSendable(apiKey)) {
      throw new ProviderError('config', 'API key contains characters that cannot be sent to a provider');
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const body: Record<string, unknown> = {
      model: this.settings.model,
      messages: messagesFor(request),
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.expectJson && !omitResponseFormat) body.response_format = { type: 'json_object' };
    // INV-37: no `tools` and no `functions` are ever sent. The model is given no
    // executable surface, so assessment, review and session writes stay in the session
    // manager's own API rather than in something a remote reply can steer.

    const controller = new AbortController();
    // Honour a signal that was already aborted when the call began: the listener below
    // only fires on a *transition* to aborted, so without this the request would be sent
    // and run the full timeout before being reported as cancelled.
    if (this.callerSignal?.aborted) controller.abort();
    let timedOut = false;
    const startedAt = performance.now();
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    this.callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    let onAborted: (() => void) | undefined;
    try {
      // An injected transport can return a body whose reads never settle, and the request
      // timer only aborts the signal — it cannot settle such a read. Racing the whole
      // round trip against that signal keeps one stalled request from holding the breaker
      // trial, and with it every later call on this instance.
      const deadline = new Promise<never>((_resolve, reject) => {
        const fail = (): void => {
          reject(this.transportFailure(new Error('request aborted'), timedOut));
        };
        onAborted = fail;
        if (controller.signal.aborted) fail();
        else controller.signal.addEventListener('abort', fail, { once: true });
      });
      const roundTrip = (async (): Promise<ChatReply> => {
        const sent = await this.transport(this.requestUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
          // A redirect would re-send the bearer token to a host this validation never
          // saw, which is how an https-only rule ends up posting to anywhere.
          redirect: 'error',
        });
        if (controller.signal.aborted) {
          // The deadline already won the race: release what arrived late rather than
          // leaving its body open on an abandoned round trip.
          void sent.body?.cancel().catch(() => undefined);
          throw this.transportFailure(new Error('request aborted'), timedOut);
        }
        return this.readReply(sent, controller.signal, {
          // Monotonic, like the timer above: a wall clock that jumps forward must not time
          // a request out early, and the injected retry clock exists so tests never wait.
          expired: () => performance.now() - startedAt >= this.timeoutMs,
          // Marking the timeout first means the abort it triggers reports the same deadline
          // failure the reader raises, instead of a generic transport error.
          abort: () => {
            timedOut = true;
            controller.abort();
          },
          error: () => this.transportFailure(new Error('request deadline'), true),
        });
      })();
      // The losing side of the race is abandoned, never awaited: its rejection must not
      // resurface as an unhandled one.
      void roundTrip.catch(() => undefined);
      return await Promise.race([roundTrip, deadline]);
    } catch (err) {
      throw this.transportFailure(err, timedOut);
    } finally {
      clearTimeout(timer);
      this.callerSignal?.removeEventListener('abort', onCallerAbort);
      if (onAborted !== undefined) controller.signal.removeEventListener('abort', onAborted);
    }
  }

  /** Turns whatever the transport threw into a classified failure with no secrets in it. */
  private transportFailure(err: unknown, timedOut: boolean): ProviderError {
    if (err instanceof ProviderError) return err;
    const secret = this.settings.apiKey;
    if (this.callerSignal?.aborted) {
      return new ProviderError('network', `Request to ${this.host} was cancelled before it completed.`);
    }
    if (timedOut) {
      return new ProviderError(
        'network',
        `No response from ${this.host} within ${this.timeoutMs} ms.`
      );
    }
    const reason = err instanceof Error ? err.message : String(err);
    // undici throws `TypeError: fetch failed` and puts the real reason (including the
    // refused redirect) on `err.cause`, so the hint must look there, not only at the
    // top-level message.
    const causeReason =
      err instanceof Error && err.cause instanceof Error ? err.cause.message : '';
    const redirected = /redirect/i.test(reason) || /redirect/i.test(causeReason);
    return new ProviderError(
      'network',
      `Could not reach ${this.host}: ${describeForeignText(secret, reason)}` +
        (redirected ? ' (the provider redirected; PALEE does not follow redirects with a credential attached.)' : '')
    );
  }

  /** Reads and classifies one response. */
  private async readReply(
    response: Response,
    signal?: AbortSignal,
    deadline?: { expired: () => boolean; abort: () => void; error: () => ProviderError }
  ): Promise<ChatReply> {
    const secret = this.settings.apiKey;
    const rawText = await readCapped(response, secret, signal, deadline);

    if (!response.ok) {
      const snippet = describeForeignText(secret, rawText);
      throw new ProviderError(
        'provider',
        `Provider returned HTTP ${response.status} at ${this.url}${snippet ? `: ${snippet}` : '.'}`,
        response.status,
        true,
        // Classified from the whole capped body, before the diagnostic truncates it: a 400
        // naming the JSON field is the refusal the compatibility resend exists for, and the
        // breaker's recovery evidence needs that fact even when the message is cut short.
        response.status === 400 ? refusedField(rawText) : undefined
      );
    }

    const envelope = tryParseJson(rawText);
    if (!envelope.ok) {
      throw new ProviderError(
        'schema',
        `Provider at ${this.url} replied with a body that is not JSON (${envelope.reason}).`
      );
    }
    // `JSON.parse('null')`, `'42'`, `'"ok"'` and `'[]'` all parse, but none is a
    // response envelope. Reaching for `.error` on the literal `null` would throw a raw
    // TypeError that escapes as an Unexpected(5); route every non-object through the same
    // schema path a malformed body already takes.
    if (envelope.value === null || typeof envelope.value !== 'object' || Array.isArray(envelope.value)) {
      throw new ProviderError(
        'schema',
        `Provider at ${this.url} replied with a JSON value that is not a response object.`
      );
    }
    const value = envelope.value as Record<string, unknown>;

    // Gateways routinely answer 200 with an error payload. Calling that a schema failure
    // would send the user to fix their prompt instead of their credential.
    const reported = value.error as { message?: unknown } | undefined;
    if (reported !== undefined) {
      const detail = describeForeignText(secret, typeof reported?.message === 'string' ? reported.message : JSON.stringify(reported));
      throw new ProviderError(
        'provider',
        `Provider at ${this.url} reported an error in a ${response.status} response${detail ? `: ${detail}` : '.'}`,
        response.status
      );
    }

    const content = extractContent(value);
    if (content === undefined) {
      throw new ProviderError('schema', `Provider at ${this.url} returned no assistant message content.`);
    }
    if (content.trim() === '') {
      throw new ProviderError(
        'schema',
        `Provider at ${this.url} returned an empty assistant message` +
          (extractFinishReason(value) === 'length' ? ' (it ran out of tokens).' : '.')
      );
    }
    const usage = extractUsage(value);
    return usage ? { text: content, usage } : { text: content };
  }
}

/** Masks every occurrence of the credential without otherwise altering the text. */
function maskSecret(secret: string | undefined, text: string): string {
  return secret && secret.length > 0 ? text.split(secret).join('***') : text;
}

/**
 * Masks the credential in every string a parsed JSON value contains — values and keys,
 * at any depth. Operates on the parsed structure rather than its serialization so a key
 * holding `"` or `\` is matched in its real spelling, not its JSON-escaped one.
 */
function maskJsonValue(secret: string, value: unknown): unknown {
  if (typeof value === 'string') return maskSecret(secret, value);
  if (Array.isArray(value)) return value.map((item) => maskJsonValue(secret, item));
  if (value !== null && typeof value === 'object') {
    const masked: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      masked[maskSecret(secret, key)] = maskJsonValue(secret, item);
    }
    return masked;
  }
  return value;
}

/**
 * Reads a response body, refusing anything larger than {@link MAX_RESPONSE_BYTES}.
 *
 * @remarks
 * The bound is enforced *while reading*, not after. Measuring a fully buffered
 * `response.text()` would let an unbounded stream allocate freely and only then complain —
 * the cap would describe the error message rather than the exposure. Chunks are collected
 * until the limit is crossed, the reader is cancelled so the stream stops producing, and
 * only then is the failure raised; the decode happens once, at the end, so a multi-byte
 * character split across chunks is not corrupted.
 */
async function readCapped(
  response: Response,
  secret: string | undefined,
  signal?: AbortSignal,
  deadline?: { expired: () => boolean; abort: () => void; error: () => ProviderError }
): Promise<string> {
  const tooBig = (): ProviderError =>
    new ProviderError(
      'provider',
      `Provider response exceeded ${MAX_RESPONSE_BYTES} bytes at ${describeForeignText(secret, response.url || 'unknown endpoint')}.`,
      response.status,
      // Local refusal: the status is carried for the exit code, not as an invitation
      // to send the same oversized request again.
      false
    );

  const stream = response.body;
  if (!stream) {
    // A synthetic or already-consumed body: nothing to stream, so fall back to the
    // buffered read and still refuse an oversized payload.
    const buffered = await response.text();
    // The buffered read has no loop to check inside, so a bodyless reply that only settles
    // after the budget is judged here — otherwise a late 400 would be reported as an HTTP
    // failure and hand a JSON caller a fresh fallback attempt.
    if (deadline !== undefined && deadline.expired()) {
      deadline.abort();
      throw deadline.error();
    }
    if (Buffer.byteLength(buffered, 'utf8') > MAX_RESPONSE_BYTES) throw tooBig();
    return buffered;
  }

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  let overflow = false;
  // The deadline can abandon this read while it is pending: the response is no longer
  // wanted, so release it rather than leaving a stream — and whatever is upstream of it —
  // open behind a call that has already returned an error.
  let onAbort: (() => void) | undefined;
  if (signal !== undefined) {
    onAbort = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    // Checked before every read and again before a `done` is accepted: a stream whose reads
    // are always ready resolves through microtasks and can starve the macrotask that would
    // fire the timer, so the bound has to be enforced by the loop that consumes it — and a
    // reply that only reaches EOF after the deadline is still late.
    const overdue = (): ProviderError | undefined =>
      deadline !== undefined && deadline.expired() ? deadline.error() : undefined;
    for (;;) {
      const beforeRead = overdue();
      if (beforeRead !== undefined) {
        deadline?.abort();
        throw beforeRead;
      }
      const { done, value } = await reader.read();
      const afterRead = overdue();
      if (afterRead !== undefined) {
        deadline?.abort();
        throw afterRead;
      }
      if (done) break;
      // A zero-length chunk carries nothing and must not sit in the collected buffers.
      if (!value || value.byteLength === 0) continue;
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) {
        overflow = true;
        break;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    if (overflow) {
      // Best-effort teardown of what is left of the stream. Deliberately not awaited: an
      // injected transport may return a cancel callback that never settles, and waiting
      // on it would keep this attempt — and the breaker trial it holds — from ever
      // returning. The response is already abandoned, so the rejection is dropped.
      void reader.cancel().catch(() => undefined);
    }
  }

  if (overflow) throw tooBig();
  return Buffer.concat(chunks).toString('utf8');
}

/** Parses only a whole JSON document, and says why anything else was rejected. */
function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, reason: 'the reply was empty' };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    const shape = trimmed.startsWith('```')
      ? 'it arrived inside a fenced code block'
      : trimmed.startsWith('{') || trimmed.startsWith('[')
        ? 'it began like JSON but did not parse as a complete document'
        : 'it was not JSON at all';
    return { ok: false, reason: `the reply was ${shape}` };
  }
}

/** Pulls the assistant message out of a chat-completions envelope. */
function extractContent(value: Record<string, unknown>): string | undefined {
  const choices = value.choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0] as { message?: { content?: unknown }; text?: unknown };
  const content = first?.message?.content ?? first?.text;
  if (typeof content === 'string') return content;
  // Some gateways return content as a parts array. Concatenating the text parts keeps the
  // contract "the assistant said this" without accepting anything else about the shape.
  if (Array.isArray(content)) {
    const text = content
      .map((part) =>
        typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('');
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

/** `finish_reason`, when present, so truncation can be named instead of guessed. */
function extractFinishReason(value: Record<string, unknown>): string | undefined {
  const choices = value.choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const reason = (choices[0] as { finish_reason?: unknown })?.finish_reason;
  return typeof reason === 'string' ? reason : undefined;
}

/** Token counts, when the gateway reports them. */
function extractUsage(value: Record<string, unknown>): UsageCounts | undefined {
  const usage = value.usage as Record<string, unknown> | undefined;
  if (!usage) return undefined;
  let parsedAny = false;
  const number = (key: string): number => {
    const raw = usage[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      parsedAny = true;
      return raw;
    }
    return 0;
  };
  const counts = {
    promptTokens: number('prompt_tokens'),
    completionTokens: number('completion_tokens'),
    totalTokens: number('total_tokens'),
  };
  // A usage object whose fields are all missing or non-numeric is not "zero tokens"; it is
  // no accounting at all. Returning zeros there would hand callers a counterfeit total.
  return parsedAny ? counts : undefined;
}
