// What the type checker cannot see: tests that let real time decide their result, and browser JavaScript, which has no
// build step to refuse a syntax error or an import of a file that is not there. `npm run check` runs it.
import { execFile } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");

// The only files that may wait on a real timer, and why.
const SLEEPS: Record<string, string> = {
  "test/browser/search.js": "until() and settle() poll the page for a named state",
};
const RACE = "races its result against a timer. Await the operation itself while the held work stays blocked: a timer in the race fails a correct test on a loaded runner.";
const SLEEP = "sleeps for a fixed time. Wait for the state the next step needs, with until() or settle() from test/browser/search.js in a fixture: a fixed sleep fails a correct check on a loaded runner.";

const parse = (path: string, source: string) => ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
const nodes = (node: ts.Node): ts.Node[] => [node, ...node.getChildren().flatMap(nodes)];
const at = (file: ts.SourceFile, node: ts.Node) => `${file.fileName}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
// The called name, whatever object it is read from: `setTimeout`, `window.setTimeout`.
const called = (node: ts.CallExpression) => (ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression).getText();
const inPromise = (node: ts.Node): boolean => !!node.parent && (ts.isNewExpression(node.parent) && node.parent.expression.getText() === "Promise" || inPromise(node.parent));

// A probe that reports its address from close() gives another worker a chance to take it.
function releasesPort(call: ts.CallExpression) {
  if (!ts.isPropertyAccessExpression(call.expression) || call.arguments[0]?.getText() !== "0") return false;
  const callback = call.arguments.at(-1), listener = call.expression.expression.getText();
  if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return false;
  const calls = nodes(callback.body).filter(ts.isCallExpression).filter(inner =>
    ts.isPropertyAccessExpression(inner.expression) && inner.expression.expression.getText() === listener);
  return calls.some(inner => called(inner) === "address") && calls.some(inner => called(inner) === "close" && inner.arguments.length);
}

/** Each place in a fixture where scheduling can decide the result. */
export function fixtureProblems(path: string, source: string) {
  const file = parse(path, source), problems: string[] = [];
  const report = (node: ts.Node, problem: string) => problems.push(`${at(file, node)} ${problem}`);
  for (const node of nodes(file)) {
    if (ts.isImportDeclaration(node) && /^["'](node:)?timers\/promises["']$/.test(node.moduleSpecifier.getText())) report(node, SLEEP);
    if (!ts.isCallExpression(node)) continue;
    const name = called(node);
    // Back can arrive before the detail finishes loading and registers its actions.
    if (name === "waitForFunction" && /^\(\)\s*=>\s*window\.railBack$/.test(node.arguments[0]?.getText() ?? "")) {
      const statement = node.parent.parent;
      if (ts.isExpressionStatement(statement) && (ts.isBlock(statement.parent) || ts.isSourceFile(statement.parent))) {
        const list = statement.parent.statements, next = list[list.indexOf(statement) + 1];
        if (next && /^assert\b.*\brailItems\b/s.test(next.getText())) report(node, "checks rail actions after waiting only for Back. Wait for the expected action too.");
      }
    }
    if (name === "listen" && releasesPort(node)) report(node, "releases a probed port. Keep the listener bound through handoff or listen on port zero directly.");
    if (/^Promise\s*\.\s*race$/.test(node.expression.getText()) && node.arguments.flatMap(nodes).some(inner => ts.isCallExpression(inner) && ["setTimeout", "delay"].includes(called(inner)))) report(node, RACE);
    if (path in SLEEPS) continue;
    // A timer that settles a promise, from inside its executor or through the resolve function it is handed.
    const settles = name === "setTimeout" && (inPromise(node) || /^(.*\.)?(resolve|reject|r|done)$/.test(node.arguments[0]?.getText() ?? ""));
    if (settles || name === "waitForTimeout") report(node, SLEEP);
  }
  return problems;
}

/** Each import in browser JavaScript that no file answers. `exists` takes a path in the repository. */
export function importProblems(path: string, source: string, exists = (target: string) => existsSync(join(root, target))) {
  const file = parse(path, source), problems: string[] = [];
  for (const node of nodes(file)) {
    const from = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ? node.moduleSpecifier
      // `import(new URL("/lib/router.js", location.origin).href)` names its file too; a computed path is not checked.
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments.flatMap(nodes).find(ts.isStringLiteral) : undefined;
    if (!from || !ts.isStringLiteral(from)) continue;
    const target = from.text.replace(/[?#].*/, "");
    // Forge serves web/ as its root, and the browser fixtures serve the repository. Nothing maps a bare name in the browser.
    const found = target.startsWith(".") ? exists(join(dirname(path), target))
      : target.startsWith("/") ? exists(target.slice(1)) || exists(join("web", target))
      : !path.startsWith("web/");
    if (!found) problems.push(`${at(file, from)} imports ${from.text}, which does not exist.`);
  }
  return problems;
}

/** The syntax error Node reports for an ES module, or nothing. */
export async function syntaxProblems(path: string, source = readFileSync(resolve(root, path), "utf8")) {
  // Compile only. Do not link or evaluate browser modules. Keep Node's line and
  // caret diagnostics on errors and support direct calls without the VM flag.
  if (vm.SourceTextModule) {
    try {
      new vm.SourceTextModule(source, { identifier: path });
      return [];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return promisify(execFile)(process.execPath, ["--check", path], { cwd: root }).then(() => [], (error: { stderr: string }) => [error.stderr.trim()]);
}

if (import.meta.main) {
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const tests = globSync("test/**/*.{ts,js,mjs}", { cwd: root }), browser = globSync(["web/**/*.js", "test/browser/*.{js,mjs}", "ios/Factory/FactoryRail.js"], { cwd: root });
  const problems = [
    ...tests.flatMap(path => fixtureProblems(path, read(path))),
    ...(await Promise.all(browser.map(async path => {
      const source = read(path);
      return [...importProblems(path, source), ...await syntaxProblems(path, source)];
    }))).flat(),
  ];
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log(`Checked ${tests.length} test files and ${browser.length} browser files.`);
}
