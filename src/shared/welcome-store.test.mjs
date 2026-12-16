import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ensureHistoryIndexes, HISTORY_INDEXES, isDuplicateKeyError, parseCustomerId } from './welcome-store.ts';
import { memoryHistory } from './testing.mjs';

test('index setup creates the unique attempt index and customer/time index', async () => {
  const history = memoryHistory();
  assert.deepEqual(await ensureHistoryIndexes(history), { created: 2, existing: 0 });
  assert.deepEqual(history.calls.createIndex, HISTORY_INDEXES.map((i) => ({ key: { ...i.key }, options: { ...i.options } })));
  assert.equal(history.calls.createIndex[0].options.unique, true);
  assert.deepEqual(history.calls.createIndex[1].key, { customer_key: 1, event_time: -1 });
});

test('index setup is idempotent and surfaces unexpected errors', async () => {
  const exists = memoryHistory({ failOn: { createIndex: Object.assign(new Error('Index already exists'), { code: 85 }) } });
  assert.deepEqual(await ensureHistoryIndexes(exists), { created: 0, existing: 2 });
  const broken = memoryHistory({ failOn: { createIndex: new Error('forbidden') } });
  await assert.rejects(ensureHistoryIndexes(broken), /forbidden/);
});

test('duplicate-key detection and customer id validation', () => {
  assert.equal(isDuplicateKeyError({ code: 11000 }), true);
  assert.equal(isDuplicateKeyError(new Error('E11000 duplicate key error collection')), true);
  assert.equal(isDuplicateKeyError(new Error('timeout')), false);
  assert.equal(parseCustomerId(56), '56');
  assert.equal(parseCustomerId('56'), '56');
  for (const bad of [0, -1, 1.5, '056', '5a', '', null, { $gt: 0 }]) assert.equal(parseCustomerId(bad), null);
});
