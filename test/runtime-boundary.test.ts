import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const src = resolve(import.meta.dirname, '../src');
const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts')).sort();

test('only the runtime registry and the T3 adapter can import T3 protocol code', () => {
  const violations = files.filter(file => !file.startsWith('t3/')).flatMap(file => {
    const imports = ts.preProcessFile(readFileSync(resolve(src, file), 'utf8')).importedFiles;
    return imports.flatMap(({ fileName }) => {
      const dependency = resolve('/', dirname(file), fileName);
      if (file === 'runtimes.ts' && dependency === '/t3/index.ts') return [];
      return dependency.startsWith('/t3/') || ['/clients.ts', '/rpc.ts'].includes(dependency) ? [`${file} imports ${fileName}`] : [];
    });
  });
  assert.deepEqual(violations, []);
});

test('runtime imports are acyclic', () => {
  const graph = new Map<string, string[]>();
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(resolve(src, file), 'utf8'), ts.ScriptTarget.Latest);
    const edges: string[] = [];
    function visit(node: ts.Node) {
      // Node erases whole type declarations. Inline type specifiers still leave a module load.
      const from = ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly ? node.moduleSpecifier
        : ts.isExportDeclaration(node) && !node.isTypeOnly ? node.moduleSpecifier
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
      if (from && ts.isStringLiteralLike(from) && from.text.startsWith('.')) {
        edges.push(relative(src, resolve(src, dirname(file), from.text.replace(/[?#].*/, ''))));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    graph.set(file, edges);
  }

  const done = new Set<string>(), path: string[] = [], cycles: string[] = [];
  function walk(file: string) {
    if (done.has(file) || !graph.has(file)) return;
    const start = path.indexOf(file);
    if (start !== -1) {
      cycles.push([...path.slice(start), file].join(' -> '));
      return;
    }
    path.push(file);
    for (const dependency of graph.get(file)!) walk(dependency);
    path.pop();
    done.add(file);
  }
  for (const file of files) walk(file);
  assert.deepEqual(cycles, []);
});
