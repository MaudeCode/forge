// Only the PR unit job stops at the first failure. test:complete arrives in
// execution order, even when another file is still holding up the spec output.
import { run } from "node:test";
import { spec } from "node:test/reporters";

const files = process.argv.slice(2);
if (!files.length) throw new Error("No test files selected");
const stop = new AbortController();
const tests = run({ files, concurrency: true, signal: stop.signal });
// An interrupted run or an empty selection cannot pass.
process.exitCode = 1;
tests.on("test:complete", result => {
  if (result.details.passed || result.todo || result.skip || stop.signal.aborted) return;
  console.error("First failing test:", result.file, result.name, result.details.error);
  stop.abort();
});
tests.on("test:summary", result => {
  if (!result.file && result.success && result.counts.passed && !stop.signal.aborted) process.exitCode = 0;
});
// A stack trace per aborted file would bury the real error in the agent's log tail.
tests.filter(() => !stop.signal.aborted).compose(spec).pipe(process.stdout);
