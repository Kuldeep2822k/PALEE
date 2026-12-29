import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(__dirname, '..');
export const TYPE_REPORT = path.join(ROOT, 'test/fixtures/public-types.golden.txt');

/** Follow the published barrel, including type-only re-exports and renamed types. */
export function publicTypeReport(): string {
  const entry = path.join(ROOT, 'dist/src/index.d.ts');
  const program = ts.createProgram([entry], {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    types: [],
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  const root = source && checker.getSymbolAtLocation(source);
  if (!root) throw new Error('Missing public declarations. Run npm run build first.');

  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const entries: string[] = [];
  for (const symbol of checker.getExportsOfModule(root)) {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    if (!(target.flags & ts.SymbolFlags.Type)) continue;
    const declarations = target.getDeclarations();
    if (!declarations?.length) throw new Error(`No declaration for ${symbol.name}`);
    const text = declarations.map((node) =>
      printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile())
    ).join('\n');
    entries.push(`// ${symbol.name}\n${text}`);
  }
  return entries.sort().join('\n\n') + '\n';
}

if (require.main === module) fs.writeFileSync(TYPE_REPORT, publicTypeReport());
