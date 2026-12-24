import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const installed = name => JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')).version;

test('the compiler can be packed with the source it bundles', () => {
  assert.equal(pkg.private, undefined);
  assert.deepEqual(pkg.bin, { 'solid-mini': './compiler/cli.mjs' });
  assert.equal(pkg.scripts.prepack, 'npm run build');
  const cli = readFileSync(new URL('../compiler/cli.mjs', import.meta.url), 'utf8');
  assert.equal(cli.startsWith('#!/usr/bin/env node\n'), true);
  for (const entry of ['dist', 'src', 'compiler', 'skills']) assert.ok(pkg.files.includes(entry), entry);
  readFileSync(new URL('../skills/solid-mini/SKILL.md', import.meta.url), 'utf8');
  assert.equal(pkg.dependencies['solid-js'], pkg.dependencies['@solidjs/signals']);
  assert.equal(installed('solid-js'), pkg.dependencies['solid-js']);
  assert.equal(installed('@solidjs/signals'), pkg.dependencies['@solidjs/signals']);
  for (const name of ['rolldown', 'typescript-compiler']) {
    assert.equal(typeof pkg.dependencies[name], 'string', name);
    assert.equal(pkg.devDependencies?.[name], undefined, name);
    require.resolve(name);
  }
});
