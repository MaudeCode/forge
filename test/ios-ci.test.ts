import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const { select } = createRequire(import.meta.url)('@maudecode/ci/lib/suites.js');
const config = JSON.parse(readFileSync(new URL('../.github/ci-suites.json', import.meta.url), 'utf8'));

test('shared dashboard inputs reach native verification', () => {
  for (const path of ['test/browser/dashboard.mjs', 'test/browser/search.js', 'web/ui/controls.js',
    'src/web.ts', 'test/fixtures/native-screen-v1.json', 'ios/HostedTests/Recovery.swift', 'ios/FactoryCore/Package.swift', '.github/ui-tests.json']) {
    assert(select(config, [path]).selected.includes('ios'), path);
  }
});
