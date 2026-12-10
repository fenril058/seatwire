import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { alive, witness, pidNamespace } from '../src/identity.mjs';
import { observeWorker } from '../src/worker.mjs';

const current = () => ({pid: process.pid, witness: witness(process.pid), pidNamespace: pidNamespace()});
const hiddenStat = pid => (path, ...args) => {
  if (path === `/proc/${pid}/stat`) throw Object.assign(Error('hidden'), {code: 'ENOENT'});
  return readFileSync(path, ...args);
};

test('alive verifies a recorded PID only in the namespace that recorded it', () => {
  const record = current();
  assert.equal(alive(record), true);
  // The same number in another PID namespace names a different process.
  assert.equal(alive({...record, pidNamespace: 'pid:[different]'}), false);
});

test('alive keeps comparing records made before PID namespaces were recorded', () => {
  const {pid, witness: start} = current();
  for (const pidNamespace of [undefined, null]) {
    assert.equal(alive({pid, witness: start, pidNamespace}), true);
    assert.equal(alive({pid, witness: start.replace(/:\d+$/, ':0'), pidNamespace}), false);
  }
});

test('alive does not count an exiting process awaiting reaping', () => {
  const record = current();
  const exiting = (path, ...args) => path === `/proc/${record.pid}/stat`
    ? readFileSync(path, 'utf8').replace(/\) \S/, ') X') : readFileSync(path, ...args);
  assert.equal(alive(record, {readFile: exiting}), false);
});

test('worker observation reports a previous boot as stopped in any recorded namespace', () => {
  const record = {...current(), pidNamespace: 'pid:[different]'};
  assert.deepEqual(observeWorker({...record, witness: `00000000-0000-4000-8000-000000000000:${record.pid}:0`}),
    {online: false, reason: 'boot-changed'});
});

test('worker observation does not report a hidden but signalable process as stopped', () => {
  const record = current();
  // procfs hides the entry, but the process still answers signal 0.
  assert.deepEqual(observeWorker(record, {readFile: hiddenStat(record.pid)}), {online: null, reason: 'process-unobservable'});
});
