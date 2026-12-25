import fs from 'node:fs';

/**
 * Temporary `fs` member replacement that is always undone.
 *
 * @remarks
 * The in-process suites patch `fs.readFileSync` (and sometimes `renameSync`)
 * to inject the read/write interleaving a child process cannot be timed into.
 * Each copy restores by hand, and a copy that throws before its own `finally`
 * leaves the patch installed for every test after it in the same worker. These
 * helpers install the whole set as a unit and restore it in `finally`, reverse
 * order, whatever the body does.
 */

/** An untyped `fs` function; callers cast to the overload they patch. */
export type FsMember = (...args: unknown[]) => unknown;

/**
 * A replacement for one `fs` member.
 *
 * @param original - The member that was installed before this patch
 * @param args - The arguments the code under test passed
 * @returns Whatever the replacement decides to return
 */
export type FsPatch = (original: FsMember, ...args: unknown[]) => unknown;

/** Member name to replacement, e.g. `{ readFileSync: (orig, path) => ... }`. */
export type FsPatchMap = Record<string, FsPatch>;

interface Restore {
  name: string;
  original: unknown;
}

function install(patches: FsPatchMap): Restore[] {
  const holder = fs as unknown as Record<string, unknown>;
  const restores: Restore[] = [];
  try {
    for (const [name, patch] of Object.entries(patches)) {
      const original = holder[name];
      if (typeof original !== 'function') {
        throw new Error(`withFsSpy: fs.${name} is not a function`);
      }
      const bound = original as FsMember;
      holder[name] = ((...args: unknown[]) => patch(bound, ...args)) as unknown;
      restores.push({ name, original });
    }
  } catch (error) {
    // A half-installed patch set is worse than no patch: undo what landed.
    for (const restore of restores.reverse()) holder[restore.name] = restore.original;
    throw error;
  }
  return restores;
}

function restore(restores: Restore[]): void {
  const holder = fs as unknown as Record<string, unknown>;
  for (const entry of restores.reverse()) holder[entry.name] = entry.original;
}

/**
 * Runs `body` with the given `fs` members replaced, restoring in `finally`.
 *
 * @param patches - Member name to replacement
 * @param body - Synchronous work that runs against the patched `fs`
 * @returns Whatever `body` returns
 */
export function withFsSpy<T>(patches: FsPatchMap, body: () => T): T {
  const restores = install(patches);
  try {
    return body();
  } finally {
    restore(restores);
  }
}

/**
 * Async form of {@link withFsSpy}.
 *
 * @param patches - Member name to replacement
 * @param body - Async work that runs against the patched `fs`
 * @returns Whatever the promise resolves to; the patch is restored after it settles
 */
export async function withFsSpyAsync<T>(patches: FsPatchMap, body: () => Promise<T>): Promise<T> {
  const restores = install(patches);
  try {
    return await body();
  } finally {
    restore(restores);
  }
}
