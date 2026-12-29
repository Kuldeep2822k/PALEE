import type { TopicMetadata } from '../storage';

/**
 * The outcome of resolving one user-supplied topic query against a loaded vault.
 *
 * @remarks Deliberately free of console output and exit codes: each command owns
 * its own wording and JSON shape, and `assess`, `review` and `progress` differ in
 * both. Only the *choice* of topic is shared. Generic over the loaded shape so a
 * metadata-only caller (`progress`, P3-06) resolves `TopicMetadata` while the
 * body-reading callers (`assess`, `review`) keep resolving `LoadedTopic` — the
 * resolution logic never touches a note body either way.
 */
type TopicQueryResolution<T extends TopicMetadata = TopicMetadata> =
  | { kind: 'single'; topic: T }
  | { kind: 'ambiguous'; candidates: T[] }
  | { kind: 'none' };

/**
 * Normalizes a vault-relative note path for the exact-path comparison below.
 *
 * @param value - A `TopicMetadata.path`, or a learner-supplied query
 * @returns The value with `\` folded to `/`, a leading `./` dropped, and on
 * win32 lowercased
 *
 * @remarks
 * `TopicMetadata.path` is already POSIX-separated (`relativeVaultPath` rewrites
 * every separator), so only the query side normally needs folding — a learner on
 * Windows who copies `Path: w\one.md` out of `session` output gets the same topic
 * as one typing `w/one.md`. Case is folded on win32 only, because only there is
 * the lookup itself case-insensitive; on POSIX `W/One.md` is a different file and
 * must not resolve to `w/one.md`.
 */
export function normalizeTopicPath(value: string): string {
  const slashed = value.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
 * Reads a `--topic` value as the query the learner meant, or `undefined` when
 * they named nothing.
 *
 * @param value - The parsed `--topic` value: `undefined` when the flag was not
 * passed, and possibly `''` or whitespace when a shell expansion produced
 * nothing
 * @returns The trimmed query, or `undefined` when there is nothing to resolve
 *
 * @remarks
 * #548 A20: an empty `--topic ""` meant three different things. `progress`
 * treated it as the flag being absent, `session` guarded it explicitly, and
 * `review`/`assess` passed it straight to {@link resolveTopicQuery}, where
 * `includes('')` matches every topic — an ambiguity error on a multi-topic
 * vault and, on a single-topic vault, a review recorded against a topic the
 * learner never named. One rule now: an empty or whitespace-only value names
 * nothing. A command whose `--topic` is optional treats it as absent; a command
 * that requires a query refuses with exit `2` before it reads the vault.
 *
 * @example
 * ```typescript
 * const query = normalizeTopicOption(options.topic);
 * const resolution = query === undefined ? null : resolveTopicQuery(loaded, query);
 * ```
 */
function normalizeTopicOption(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

/**
 * Resolves one spelling of a topic query: an exact `palee_id`, a title
 * substring, or — when `includePath` allows it — the exact vault path the CLI
 * itself printed for a topic.
 *
 * @param loaded - Topics from `loadTopics` or `loadTopicMetadata`, in load order.
 * @param query - The spelling to try, exactly as it should be compared.
 * @param includePath - Whether an exact vault-path match may resolve the query
 * @returns The single match, every candidate when more than one matches and none
 * is exact, or `none` when nothing matches.
 */
function resolveOneSpelling<T extends TopicMetadata>(
  loaded: T[],
  query: string,
  includePath: boolean
): TopicQueryResolution<T> {
  // An exact id wins outright: `T-math` is the learner naming a topic, and a
  // neighbour called `T-math-2` matching it by substring must not turn a
  // specific request into an ambiguity error that writes nothing — nor, under
  // the first-match-wins resolution `progress` used to do, silently report on
  // the wrong topic.
  const exactId = loaded.filter((t) => t.palee_id === query);
  // INV-27's second rung: an exact title (case-insensitive, because a learner
  // typing a displayed title should not have to match its capitalisation) beats
  // a longer title that merely contains it. Without this rung `Git` and
  // `Git Rebase` resolved to an ambiguity error even though one title is exact.
  const exactTitle = loaded.filter((t) => t.title.toLowerCase() === query.toLowerCase());
  const candidates =
    exactId.length > 0
      ? exactId
      : exactTitle.length > 0
        ? exactTitle
        : loaded.filter(
            (t) =>
              t.palee_id.toLowerCase().includes(query.toLowerCase()) ||
              t.title.toLowerCase().includes(query.toLowerCase())
          );

  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  // `noUncheckedIndexedAccess` types `candidates[0]` as possibly-undefined; the
  // length guard keeps this equivalent for every reachable state.
  const single = candidates.length === 1 ? candidates[0] : undefined;
  if (single !== undefined) return { kind: 'single', topic: single };

  if (!includePath) return { kind: 'none' };
  return resolveByPath(loaded, query);
}

/**
 * Resolves a query as the exact vault path the CLI printed for a topic.
 *
 * @param loaded - Topics from `loadTopics` or `loadTopicMetadata`, in load order.
 * @param query - The spelling to compare against each topic's vault path.
 * @returns The one note at that path, or `none`.
 *
 * @remarks
 * #313: `next`, `plan` and `adopt` print a topic's vault path, so the learner has been
 * handed an identifier the tool then refused. #442 deliberately did NOT widen this to a
 * loose basename or an extension-less path: `one.md`/`w/one` must stay refused for a note
 * at `w/one.md` (a bare fragment turns every lookup into a candidate hunt, and a shared
 * stem is ambiguous). The CLI prints the full path, so `01-python-basics.md` already
 * resolves. The comparison uses the spelling it was handed verbatim: the path the CLI
 * printed is the path on disk, and a leading space is part of the name.
 */
function resolveByPath<T extends TopicMetadata>(loaded: T[], query: string): TopicQueryResolution<T> {
  const wanted = normalizeTopicPath(query);
  const byPath = loaded.filter((t) => normalizeTopicPath(t.path) === wanted);
  return resolveCandidates(byPath);
}

/**
 * Resolves a topic query to the topic the learner meant, trying the spelling they
 * typed before the trimmed one.
 *
 * @param loaded - Topics from `loadTopics` or `loadTopicMetadata`, in load order.
 * @param query - The query with a shell's surrounding whitespace trimmed.
 * @param rawQuery - The value the learner actually typed; defaults to `query`.
 * @returns The single match, every candidate when more than one matches and none
 * is exact, or `none` when nothing matches.
 *
 * @remarks
 * #548 A20: a padded `--topic` should name the same topic as the unpadded one, so
 * the trimmed spelling is a candidate. It is only ever a *fallback* — tried after
 * the typed spelling matched nothing at all — because trimming can otherwise
 * retarget a query that already worked: ` T-math ` is a title substring that
 * matches one note, while `T-math` is the exact `palee_id` of a different one.
 * An assessment or review silently recorded against the wrong note is the failure
 * this ordering prevents, and it costs nothing: a query that matched before still
 * matches, from the same branch, on the same note.
 *
 * The fallback matches ids and titles only, never a vault path. A path the learner
 * pasted from a previous run is exact by definition: when that note has since been
 * moved or deleted the query has to be refused, not slid onto whatever note now
 * sits at the trimmed spelling — the fingerprint check protects the file it picks,
 * not the choice of file.
 *
 * @example
 * ```typescript
 * const r = resolveTopicQuery(loadTopics(vaultPath), 'T-math');
 * if (r.kind === 'single') console.log(r.topic.title);
 * ```
 */
function resolveTopicQuery<T extends TopicMetadata>(
  loaded: T[],
  query: string,
  rawQuery: string = query
): TopicQueryResolution<T> {
  // A path-shaped spelling is resolved as a path and nothing else. `next`, `plan` and
  // `adopt` print a vault path, so the learner pasting one means that note; a note whose
  // title merely contains the same text is not the note they named, and a path whose note
  // is gone must stay a refusal rather than be revived by trimming it.
  if (isPathShaped(rawQuery)) return resolvePathShaped(loaded, rawQuery, query);
  const typed = resolveOneSpelling(loaded, rawQuery, true);
  if (typed.kind !== 'none' || rawQuery === query) return typed;
  // The trimmed fallback exists for a shell that padded a real id or title. It never
  // matches a path: that spelling was already refused above.
  return resolveOneSpelling(loaded, query, false);
}

/**
 * Resolves a path-shaped query to the note at that path, or to the topic whose id spells
 * it, refusing when both readings name different notes.
 *
 * @param loaded - Topics from `loadTopics` or `loadTopicMetadata`, in load order.
 * @param rawQuery - The spelling the learner typed.
 * @param query - The same spelling trimmed.
 * @returns The one note the query names, or `ambiguous` when the two readings disagree.
 *
 * @remarks
 * The path reading comes first because a pasted path is the common case and a title guess
 * is exactly the retarget #548 A13 reported. An exact `palee_id` is an explicit identifier
 * the CLI hands back in its own output, so an id that happens to spell a path (`T-x.md`)
 * still resolves — but if that spelling also names a different note's path, nothing may
 * win silently and the caller is told to disambiguate.
 */
function resolvePathShaped<T extends TopicMetadata>(
  loaded: T[],
  rawQuery: string,
  query: string
): TopicQueryResolution<T> {
  const byId = loaded.filter((t) => t.palee_id === rawQuery || t.palee_id === query);
  let byPath = resolveByPath(loaded, rawQuery);
  if (byId.length === 0) return byPath;

  // A leading space can belong to a real filename. Only check the trimmed path
  // for a collision with an exact ID. It can never select a note on its own.
  if (byPath.kind === 'none' && rawQuery !== query && byId.some((t) => t.palee_id === query)) {
    byPath = resolveByPath(loaded, query);
  }
  if (byPath.kind === 'none') return resolveCandidates(byId);
  const paths = byPath.kind === 'single' ? [byPath.topic] : byPath.candidates;
  return resolveCandidates([...new Set([...byId, ...paths])]);
}

/**
 * Resolves the distinct topics named by an exact ID or a colliding path.
 *
 * @param candidates - Matching topics, with each note represented once
 * @returns The single match, every candidate when several share the id, or `none`
 */
function resolveCandidates<T extends TopicMetadata>(candidates: T[]): TopicQueryResolution<T> {
  if (candidates.length === 0) return { kind: 'none' };
  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  const only = candidates[0];
  if (only === undefined) return { kind: 'none' };
  return { kind: 'single', topic: only };
}

/**
 * True when a query has the shape of a vault path rather than of an id or title.
 *
 * @param value - The spelling a learner typed
 * @returns True for a query carrying a separator or ending in `.md`
 *
 * @remarks
 * A root-level note's path is just its filename, so the `.md` suffix has to count as a
 * path shape too — otherwise removing that note would let the trimmed fallback select
 * whatever other note carries the same text.
 */
function isPathShaped(value: string): boolean {
  // A leading ./ or .\ is itself a path marker, even after resolution strips it.
  return /[\\/]/.test(value) || /\.md$/i.test(value.trim());
}

export { normalizeTopicOption, resolveTopicQuery };
export type { TopicQueryResolution };
