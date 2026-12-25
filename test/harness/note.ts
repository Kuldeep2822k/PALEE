import { stringify } from 'yaml';

/**
 * A flat-frontmatter topic note for CLI fixtures.
 *
 * @remarks
 * Nine suites hand-build the same managed-note shape; the copies differ only in
 * the id, title, prerequisite list, mastery and any extra managed keys. This
 * builder emits the on-disk shape the loader expects (flat keys, block-style
 * `depends_on` when non-empty) so a fixture cannot quietly drift from it.
 */

/** Fields for {@link buildNote}; string values are quoted when YAML would retype them. */
export interface NoteFixtureOptions {
  /** `palee_id` the note declares. */
  id: string;
  /** `title` and H1; defaults to the id. */
  title?: string;
  /** `depends_on` entries; emitted block-style when non-empty. */
  deps?: string[];
  /** `topic_mastery`; defaults to 0. */
  mastery?: number;
  /** `difficulty`; omitted from the frontmatter when not given. */
  difficulty?: string;
  /** `palee_schema`; defaults to 1. */
  schema?: number;
  /** Extra raw frontmatter lines, appended after the managed keys. */
  extra?: string[];
  /** Note body; defaults to an H1 carrying the title. */
  body?: string;
}

/**
 * Builds one topic note as text, ready for `fs.writeFileSync`.
 *
 * @param options - Id plus any overrides
 * @returns The note's exact bytes
 */
export function buildNote(options: NoteFixtureOptions): string {
  const title = options.title ?? options.id;
  // The managed keys go through the YAML serializer rather than being formatted
  // here: it quotes a value whose plain form would be retyped (`null`, `123`),
  // and indents a multi-line one instead of leaving its continuation at column 0.
  const managed: Record<string, unknown> = {
    palee_schema: options.schema ?? 1,
    palee_id: options.id,
    title,
  };
  if (options.difficulty !== undefined) managed.difficulty = options.difficulty;
  managed.depends_on = options.deps ?? [];
  managed.topic_mastery = options.mastery ?? 0;

  const frontmatter = [
    '---',
    // `lineWidth: 0` keeps one key on one line; `stringify` ends the document
    // with one newline, which the join would otherwise double.
    ...stringify(managed, { lineWidth: 0 }).replace(/\n$/, '').split('\n'),
  ];
  if (options.extra) frontmatter.push(...options.extra);
  frontmatter.push('---', '', options.body ?? `# ${title}`, '');

  return frontmatter.join('\n');
}
