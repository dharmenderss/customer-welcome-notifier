import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACL_RESOURCE, buildFilter, createMain, decodeCursor, encodeCursor, parseLimit } from './index.ts';
import { customerKey } from '../../../shared/welcome-store.ts';
import { memoryHistory } from '../../../shared/testing.mjs';

const key = customerKey('42');
const doc = (n, extra = {}) => ({
  _id: n.toString(16).padStart(64, '0'),
  attempt_id: n.toString(16).padStart(64, '0'),
  customer_key: key,
  status: 'delivered',
  capture_id: `cap-${n}`,
  event_time: `2026-12-1${n}T10:00:00.000Z`,
  received_at: `2026-12-1${n}T10:00:01.000Z`,
  completed_at: `2026-12-1${n}T10:00:02.000Z`,
  error_category: null,
  ...extra,
});

function setup({ allowed = true, history = memoryHistory(), open } = {}) {
  const logs = [];
  let aclCalls = 0;
  let opens = 0;
  const handler = createMain({
    isAllowed: async () => { aclCalls++; if (allowed instanceof Error) throw allowed; return allowed; },
    history: open ?? (async () => { opens++; return { history, close: async () => {} }; }),
    log: (entry) => logs.push(entry),
  });
  return { handler, history, logs, get aclCalls() { return aclCalls; }, get opens() { return opens; } };
}

test('ACL resource is derived from the app id and customer mass action', () => {
  assert.match(ACL_RESOURCE, /customer.?welcome.?notifier/i);
  assert.match(ACL_RESOURCE, /welcome_history_view/);
});

test('rejects invalid customer id, limit or cursor before ACL or database access', async () => {
  for (const params of [{}, { customerId: 'abc' }, { customerId: '0' }, { customerId: '42', limit: '0' }, { customerId: '42', limit: '51' },
    { customerId: '42', limit: '5;drop' }, { customerId: '42', cursor: '{"$ne":null}' }, { customerId: { $gt: 0 } }]) {
    const fixture = setup();
    assert.deepEqual((await fixture.handler(params)).statusCode, 400, JSON.stringify(params));
    assert.equal(fixture.aclCalls, 0);
    assert.equal(fixture.opens, 0);
  }
});

test('denied or failing ACL check returns 403 without touching the database', async () => {
  for (const allowed of [false, new Error('401')]) {
    const fixture = setup({ allowed });
    assert.equal((await fixture.handler({ customerId: '42' })).statusCode, 403);
    assert.equal(fixture.opens, 0);
  }
});

test('no attempts yet is a 200 with an empty list, distinct from errors', async () => {
  const fixture = setup();
  const res = await fixture.handler({ customerId: '42' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { customer_id: '42', attempts: [], next_cursor: null });
});

test('returns newest attempts first with a cursor for the next page, and never exposes the customer key', async () => {
  const history = memoryHistory();
  for (const n of [1, 2, 3]) history.docs.set(doc(n)._id, doc(n));
  history.docs.set('f'.repeat(64), { ...doc(4), _id: 'f'.repeat(64), customer_key: customerKey('99') });
  const fixture = setup({ history });

  const first = await fixture.handler({ customerId: '42', limit: '2' });
  assert.deepEqual(first.body.attempts.map((a) => a.capture_id), ['cap-3', 'cap-2']);
  assert.ok(first.body.next_cursor);
  assert.doesNotMatch(JSON.stringify(first.body), new RegExp(key));

  const second = await fixture.handler({ customerId: '42', limit: '2', cursor: first.body.next_cursor });
  assert.deepEqual(second.body.attempts.map((a) => a.capture_id), ['cap-1']);
  assert.equal(second.body.next_cursor, null);
});

test('caller-supplied filter objects never reach the database client', async () => {
  const fixture = setup();
  await fixture.handler({ customerId: '42', filter: { $where: 'sleep(1000)' }, customer_key: { $ne: null } });
  assert.deepEqual(fixture.history.calls.find, [{ customer_key: key }]);
});

test('database read failure returns an explicit 503 instead of an empty result', async () => {
  const fixture = setup({ history: memoryHistory({ failOn: { find: new Error('read failed') } }) });
  const res = await fixture.handler({ customerId: '42' });
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, 'storage_unavailable');
  assert.equal(res.body.attempts, undefined);
});

test('database open failure returns 503', async () => {
  const fixture = setup({ open: async () => { throw new Error('no db'); } });
  assert.equal((await fixture.handler({ customerId: '42' })).statusCode, 503);
});

test('pagination limits and cursor codec', () => {
  assert.equal(parseLimit(undefined), 20);
  assert.equal(parseLimit('50'), 50);
  assert.equal(parseLimit(51), null);
  const cursor = encodeCursor(doc(2));
  assert.deepEqual(decodeCursor(cursor), { t: doc(2).event_time, id: doc(2)._id });
  assert.equal(decodeCursor(Buffer.from(JSON.stringify({ t: { $gt: '' }, id: 'x' })).toString('base64url')), null);
  assert.deepEqual(buildFilter(key, { t: doc(2).event_time, id: doc(2)._id }), {
    customer_key: key,
    $or: [{ event_time: { $lt: doc(2).event_time } }, { event_time: doc(2).event_time, _id: { $lt: doc(2)._id } }],
  });
});
