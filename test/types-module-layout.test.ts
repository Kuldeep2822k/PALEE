/**
 * Shared-type module layout guard (#66).
 *
 * Domain types live in focused modules under `src/types/`. `src/types.ts` is a
 * compatibility re-export barrel only: it keeps the published root surface and
 * the legacy `dist/src/types` deep import working while internal code imports
 * the owning module directly.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import * as legacyTypes from '../src/types';
import * as topicTypes from '../src/types/topic';
import * as dependencyTypes from '../src/types/dependency';

const ROOT = path.resolve(__dirname, '..');
const TYPES_DIR = path.join(ROOT, 'src', 'types');
const BARREL = path.join(ROOT, 'src', 'types.ts');

function domainModules(): string[] {
  return fs
    .readdirSync(TYPES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => entry.name.slice(0, -3))
    .sort();
}

/** Every module specifier in a file, including side-effect imports and re-exports. */
function moduleSpecifiers(fileName: string, text: string): string[] {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specifiers: string[] = [];
  const record = (node: ts.Node | undefined): void => {
    if (node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
      specifiers.push(node.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      record(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      record(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      record(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      record(node.arguments[0]);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      record(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function assertSiblingOnly(name: string, text: string, modules: readonly string[]): string[] {
  const imports = moduleSpecifiers(`${name}.ts`, text);
  assert.ok(
    imports.every((specifier) => specifier.startsWith('./')),
    `${name}.ts may only import sibling type modules, got: ${imports.join(', ')}`,
  );
  const deps = imports.map((specifier) => specifier.slice(2));
  for (const dep of deps) assert.ok(modules.includes(dep), `${name}.ts imports unknown module ${dep}`);
  return deps;
}

describe('shared type modules (#66)', () => {
  test('src/types.ts is a re-export-only barrel over the focused modules', () => {
    const text = fs.readFileSync(BARREL, 'utf8');
    assert.doesNotMatch(
      text,
      /^export\s+(?:interface|type|function|const|enum|class)\b/m,
      'src/types.ts must not define domain declarations; add them to the owning module under src/types/',
    );
    const reexported = [...text.matchAll(/^export \* from '\.\/types\/([a-z-]+)';$/gm)]
      .map((match) => match[1])
      .sort();
    assert.deepStrictEqual(reexported, domainModules(), 'every src/types module must be re-exported once');
  });

  test('focused type modules import only sibling type modules and form no cycle', () => {
    const modules = domainModules();
    assert.ok(modules.length > 1, 'the types split must produce focused modules');
    const graph = new Map<string, string[]>();
    for (const name of modules) {
      const text = fs.readFileSync(path.join(TYPES_DIR, `${name}.ts`), 'utf8');
      graph.set(name, assertSiblingOnly(name, text, modules));
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (name: string): void => {
      if (visiting.has(name)) throw new Error(`cycle detected through src/types/${name}.ts`);
      if (visited.has(name)) return;
      visiting.add(name);
      for (const dep of graph.get(name) ?? []) visit(dep);
      visiting.delete(name);
      visited.add(name);
    };
    for (const name of modules) visit(name);
  });

  test('the import guard rejects side-effect imports and unknown sibling modules', () => {
    const modules = domainModules();
    assert.deepStrictEqual(moduleSpecifiers('synthetic.ts', "import 'node:fs';"), ['node:fs']);
    assert.throws(
      () => assertSiblingOnly('synthetic', "import 'node:fs';", modules),
      /may only import sibling type modules/,
    );
    assert.throws(
      () => assertSiblingOnly('synthetic', "export * from 'node:fs';", modules),
      /may only import sibling type modules/,
    );
    assert.throws(
      () => assertSiblingOnly('synthetic', "import type { X } from './missing';", modules),
      /imports unknown module/,
    );
  });

  test('the compatibility barrel re-exports the same runtime helpers as the owning modules', () => {
    assert.strictEqual(legacyTypes.normalizeDifficulty, topicTypes.normalizeDifficulty);
    assert.strictEqual(legacyTypes.normalizeAssessedAt, topicTypes.normalizeAssessedAt);
    assert.strictEqual(legacyTypes.normalizeDependsOnSource, dependencyTypes.normalizeDependsOnSource);
    assert.strictEqual(legacyTypes.isAdvisoryDependsOnSource, dependencyTypes.isAdvisoryDependsOnSource);
  });
});
