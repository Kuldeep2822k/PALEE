/**
 * A flat-frontmatter topic note for CLI fixtures.
 *
 * @remarks
 * Nine suites hand-build the same managed-note shape; the copies differ only in
 * the id, title, prerequisite list, mastery and any extra managed keys. This
 * builder emits the on-disk shape the loader expects (flat keys, block-style
 * `depends_on` when non-empty) so a fixture cannot quietly drift from it.
 */

/** Fields for {@link buildNote}; values must be plain YAML scalars. */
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
  const frontmatter = [
    '---',
    `palee_schema: ${options.schema ?? 1}`,
    `palee_id: ${options.id}`,
    `title: ${title}`,
  ];
  if (options.difficulty !== undefined) frontmatter.push(`difficulty: ${options.difficulty}`);
  const deps = options.deps ?? [];
  if (deps.length > 0) {
    frontmatter.push('depends_on:', ...deps.map((dep) => `  - ${dep}`));
  } else {
    frontmatter.push('depends_on: []');
  }
  frontmatter.push(`topic_mastery: ${options.mastery ?? 0}`);
  if (options.extra) frontmatter.push(...options.extra);
  frontmatter.push('---', '', options.body ?? `# ${title}`, '');

  return frontmatter.join('\n');
}
