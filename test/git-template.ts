// A Git fixture built once per test file and copied for each test: building it starts several Git processes, a copy starts none.
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** `build` fills the template directory, and turns off `maintenance.auto` in each repository so Git leaves no process writing to it. `links` names the files in it that hold its absolute path, which each copy replaces with its own. */
export function gitTemplate(build: (dir: string) => void, links: string[]): (into: string) => void {
  let template: string | undefined;
  return into => {
    if (!template) {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-git-template-')));
      process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
      build(dir); template = dir;
    }
    cpSync(template, into, { recursive: true, verbatimSymlinks: true });
    for (const link of links) writeFileSync(join(into, link), readFileSync(join(into, link), 'utf8').replaceAll(template, realpathSync(into)));
  };
}
