import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

export function runPaths(root, kind, id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`) {
  if (!/^[a-z0-9-]+$/i.test(kind) || !/^[a-z0-9-]+$/i.test(id)) throw new TypeError('Invalid benchmark run name');
  return {
    id,
    generated: path.join(root, 'benchmarks', '.generated', kind, id),
    results: path.join(root, 'benchmarks', 'results', `${kind}-runs`, id),
  };
}

// Read the source run for a follow-up step. The caller reserves its own run;
// reading an existing measurement must never mutate it.
export async function openRun(root, kind, reference) {
  if (!reference) throw new TypeError(`Pass the ${kind} run id or directory printed by the runner`);
  const directory = reference.includes('/')
    ? path.resolve(reference)
    : path.join(root, 'benchmarks', 'results', `${kind}-runs`, reference);
  const file = path.join(directory, 'run.json');
  const metadata = JSON.parse(await readFile(file));
  return { id: metadata.runId ?? path.basename(directory), directory, metadata };
}

export async function reserveRun(run) {
  for (const directory of [run.generated, run.results]) {
    await mkdir(path.dirname(directory), { recursive: true });
    // An existing run is evidence, even when incomplete. Never reuse its directory.
    await mkdir(directory);
  }
  const metadata = { runId: run.id, startedAt: new Date().toISOString(), state: 'running' };
  const save = () => writeFileSync(path.join(run.results, 'run.json'), JSON.stringify(metadata, null, 2) + '\n');
  save();
  const failed = error => { metadata.error = error.stack ?? String(error); };
  const exited = code => {
    if (metadata.state !== 'running') return;
    metadata.state = 'failed';
    metadata.exitCode = code;
    metadata.finishedAt = new Date().toISOString();
    save();
  };
  // These interrupt signals bypass the exit listener. Save the reason before
  // restoring the signal's termination behavior.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const interrupted = signal => {
    if (metadata.state !== 'running') return;
    metadata.state = 'failed';
    metadata.signal = signal;
    metadata.error = `Terminated by ${signal}`;
    metadata.finishedAt = new Date().toISOString();
    save();
    release();
    process.kill(process.pid, signal);
  };
  const handlers = new Map(signals.map(signal => [signal, () => interrupted(signal)]));
  const release = () => {
    process.removeListener('uncaughtExceptionMonitor', failed);
    process.removeListener('exit', exited);
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };
  for (const [signal, handler] of handlers) process.on(signal, handler);
  process.on('uncaughtExceptionMonitor', failed);
  process.once('exit', exited);
  run.finish = (state, details = {}) => {
    assert(['complete', 'failed'].includes(state), 'A run must finish complete or failed');
    assert.equal(metadata.state, 'running', 'A finished run cannot be finished again');
    Object.assign(metadata, details, { state, finishedAt: new Date().toISOString() });
    save();
    release();
  };
}

export function completeRun(run, details) {
  assert(run.finish, 'Reserve the run before completing it');
  run.finish('complete', details);
}

export function failRun(run, error) {
  assert(run.finish, 'Reserve the run before failing it');
  run.finish('failed', { error: error.stack ?? String(error) });
}

export async function hashFiles(root, files) {
  return Object.fromEntries(await Promise.all(files.map(async file => [
    file, createHash('sha256').update(await readFile(path.join(root, file))).digest('hex'),
  ])));
}

export function hashDrift(recorded, current) {
  return Object.entries(recorded).flatMap(([file, before]) =>
    current[file] === before ? [] : [{ file, before, after: current[file] ?? null }]);
}

export async function verifyHashes(root, expected) {
  assert.deepEqual(await hashFiles(root, Object.keys(expected)), expected, 'Benchmark inputs or bundles changed during measurement');
}
