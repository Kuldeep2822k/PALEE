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

/**
 * One string as a YAML scalar.
 *
 * @remarks
 * `stringify` quotes only when the plain form would be retyped: `Alpha` stays
 * `Alpha`, while `null`, `123` and `a: b` are quoted so they parse back as the
 * strings they were given as. Fixtures therefore keep their exact bytes.
 */
const yamlScalar = (value: string): string => stringify(value).trimEnd();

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
  const frontmatter = [
    '---',
    `palee_schema: ${options.schema ?? 1}`,
    `palee_id: ${yamlScalar(options.id)}`,
    `title: ${yamlScalar(title)}`,
  ];
  if (options.difficulty !== undefined) frontmatter.push(`difficulty: ${yamlScalar(options.difficulty)}`);
  const deps = options.deps ?? [];
  if (deps.length > 0) {
    frontmatter.push('depends_on:', ...deps.map((dep) => `  - ${yamlScalar(dep)}`));
  } else {
    frontmatter.push('depends_on: []');
  }
  frontmatter.push(`topic_mastery: ${options.mastery ?? 0}`);
  if (options.extra) frontmatter.push(...options.extra);
  frontmatter.push('---', '', options.body ?? `# ${title}`, '');

  return frontmatter.join('\n');
}
