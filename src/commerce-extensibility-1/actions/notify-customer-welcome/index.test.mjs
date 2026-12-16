import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMain, NEW_CUSTOMER_TOLERANCE_MS } from './index.ts';
import { attemptId, customerKey } from '../../../shared/welcome-store.ts';
import { memoryHistory, memoryState } from '../../../shared/testing.mjs';

const defaultUrl = 'https://aisenseapi.com/services/v1/webhook_capture';
const EMAIL = 'sensitive@example.com';
const event = { data: { value: { id: 42, email: EMAIL, created_at: '2026-12-16 12:00:00', updated_at: '2026-12-16 12:00:00' } } };
const capture = { capture_id: 'cap-1', update_url: 'https://updates.example.org/update' };
const ok = () => [{ ok: true, json: async () => capture }, { ok: true }];
const withValue = (patch) => ({ data: { value: { ...event.data.value, ...patch } } });

function setup({ config = null, responses = ok(), history = memoryHistory(), current = memoryState(), stores } = {}) {
  const calls = [];
  const logs = [];
  let initCount = 0;
  let storeOpens = 0;
  let closes = 0;
  const handler = createMain({
    init: async () => { initCount++; },
    read: async () => ({ config }),
    post: async (...args) => {
      calls.push(args);
      const result = responses[calls.length - 1];
      if (result instanceof Error) throw result;
      return result;
    },
    log: (entry) => logs.push(entry),
    stores: stores ?? (async () => { storeOpens++; return { history, current, close: async () => { closes++; } }; }),
    now: () => new Date('2026-12-16T12:00:05.000Z'),
  });
  return { handler, calls, logs, history, current, get initCount() { return initCount; }, get storeOpens() { return storeOpens; }, get closes() { return closes; } };
}

const assertNoPii = (fixture) => {
  const persisted = JSON.stringify([...fixture.history.docs.values(), ...fixture.current.records.values(), fixture.logs]);
  assert.doesNotMatch(persisted, /sensitive@example\.com|sensitive/);
};

test('new customer uses schema default, sends event timestamp, stores history and returns capture id', async () => {
  const fixture = setup();
  const id = attemptId('42', '2026-12-16 12:00:00');
  assert.deepEqual(await fixture.handler(event), { statusCode: 200, body: { capture_id: 'cap-1', attempt_id: id, processed: true } });
  assert.equal(fixture.initCount, 1);
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.calls[0][0], defaultUrl);
  assert.equal(fixture.calls[0][1].method, 'POST');
  assert.equal(fixture.calls[0][1].body, '');
  assert.equal(fixture.calls[1][0], capture.update_url);
  assert.deepEqual(JSON.parse(fixture.calls[1][1].body), { email: EMAIL, created_at: event.data.value.created_at });

  const doc = fixture.history.docs.get(id);
  assert.equal(doc.status, 'delivered');
  assert.equal(doc.capture_id, 'cap-1');
  assert.equal(doc.customer_key, customerKey('42'));
  assert.equal(doc.event_time, '2026-12-16T12:00:00.000Z');
  assert.equal(doc.error_category, null);
  assert.deepEqual(fixture.current.records.get(customerKey('42')), { attempt_id: id, status: 'delivered', capture_id: 'cap-1', updated_at: '2026-12-16T12:00:05.000Z' });
  assert.equal(fixture.closes, 1);
  assertNoPii(fixture);
});

test('merchant override is used for capture session', async () => {
  const fixture = setup({ config: { value: 'https://merchant.example.org/capture' } });
  assert.equal((await fixture.handler(event)).statusCode, 200);
  assert.equal(fixture.calls[0][0], 'https://merchant.example.org/capture');
});

test('new customer whose updated_at lags created_at by 1s is still welcomed', async () => {
  const fixture = setup();
  const res = await fixture.handler(withValue({ created_at: '2026-12-16 13:31:04', updated_at: '2026-12-16 13:31:05' }));
  assert.equal(res.body.processed, true);
  assert.equal(fixture.calls.length, 2);
});

test('customer update beyond the tolerance is skipped before reading config or storage', async () => {
  const fixture = setup();
  const later = new Date(Date.parse('2026-12-16T12:00:00Z') + NEW_CUSTOMER_TOLERANCE_MS + 1000).toISOString().replace('T', ' ').slice(0, 19);
  assert.deepEqual(await fixture.handler(withValue({ updated_at: later })), { statusCode: 200, body: { skipped: true, reason: 'customer_updated' } });
  assert.equal(fixture.initCount, 0);
  assert.equal(fixture.storeOpens, 0);
  assert.equal(fixture.calls.length, 0);
});

test('event without a customer id is skipped (no deterministic key) and never sent', async () => {
  const fixture = setup();
  const { id: _omit, ...noId } = event.data.value;
  assert.deepEqual(await fixture.handler({ data: { value: noId } }), { statusCode: 200, body: { skipped: true, reason: 'missing_customer_id' } });
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.storeOpens, 0);
});

test('invalid event skips without leaking email', async () => {
  for (const patch of [{ created_at: '' }, { created_at: 'yesterday' }, { email: 'not-an-email' }, { id: -1, created_at: 'x' }]) {
    const fixture = setup();
    assert.equal((await fixture.handler(withValue(patch))).body.reason, 'invalid_payload');
    assert.equal(fixture.calls.length, 0);
    assert.doesNotMatch(JSON.stringify(fixture.logs), /sensitive@example.com/);
  }
});

test('invalid or empty override skips and logs configuration error', async () => {
  for (const value of ['', 'not-a-url', 'http://insecure.example.org']) {
    const fixture = setup({ config: { value } });
    assert.deepEqual(await fixture.handler(event), { statusCode: 200, body: { skipped: true, reason: 'configuration_error' } });
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.logs[0].phase, 'config_validation');
    assert.equal(fixture.history.docs.size, 0, 'a config error must not consume the attempt');
  }
});

test('config read failure skips and logs safely', async () => {
  const logs = [];
  const handler = createMain({ init: async () => {}, read: async () => { throw new Error(`secret ${EMAIL}`); }, log: (entry) => logs.push(entry) });
  assert.equal((await handler(event)).body.reason, 'configuration_error');
  assert.doesNotMatch(JSON.stringify(logs), /sensitive@example.com/);
});

test('duplicate event delivery calls the welcome service once and keeps one history row and one State record', async () => {
  const fixture = setup({ responses: [...ok(), ...ok()] });
  const first = await fixture.handler(event);
  const second = await fixture.handler(structuredClone(event));
  assert.equal(first.body.processed, true);
  assert.deepEqual(second, { statusCode: 200, body: { skipped: true, reason: 'duplicate', attempt_id: first.body.attempt_id } });
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.history.docs.size, 1);
  assert.equal(fixture.current.records.size, 1);
  assert.equal(fixture.history.docs.get(first.body.attempt_id).status, fixture.current.records.get(customerKey('42')).status);
});

test('attempt ids are deterministic per customer creation', () => {
  assert.equal(attemptId('42', '2026-12-16 12:00:00'), attemptId('42', '2026-12-16 12:00:00'));
  assert.notEqual(attemptId('42', '2026-12-16 12:00:00'), attemptId('43', '2026-12-16 12:00:00'));
  assert.notEqual(attemptId('42', '2026-12-16 12:00:00'), attemptId('42', '2026-12-16 12:00:01'));
  assert.match(attemptId('42', 'x'), /^[a-f0-9]{64}$/);
  assert.notEqual(customerKey('42'), '42');
});

test('storage unavailable returns an explicit error and never calls the welcome service', async () => {
  const fixture = setup({ stores: async () => { throw new Error('db down'); } });
  const res = await fixture.handler(event);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, 'storage_unavailable');
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.logs[0].phase, 'storage_open');
});

test('database claim failure (non-duplicate) returns explicit error without sending', async () => {
  const fixture = setup({ history: memoryHistory({ failOn: { insertOne: new Error('write failed') } }) });
  const res = await fixture.handler(event);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, 'storage_unavailable');
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.closes, 1);
});

test('capture HTTP rejection records a bounded failure, does not retry or leak PII', async () => {
  const fixture = setup({ responses: [{ ok: false, status: 503, json: async () => ({ echo: EMAIL }) }] });
  const res = await fixture.handler(event);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error, 'welcome_service_error');
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.logs[0].phase, 'capture_session');
  const doc = fixture.history.docs.get(res.body.attempt_id);
  assert.equal(doc.status, 'failed');
  assert.equal(doc.error_category, 'capture_http_error');
  assert.equal(fixture.current.records.get(customerKey('42')).status, 'failed');
  assertNoPii(fixture);
});

test('upstream timeout is categorised as timeout', async () => {
  const timeout = Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
  const fixture = setup({ responses: [timeout] });
  const res = await fixture.handler(event);
  assert.equal(fixture.history.docs.get(res.body.attempt_id).error_category, 'timeout');
});

test('second POST failure does not retry and keeps capture id with failed status', async () => {
  const fixture = setup({ responses: [{ ok: true, json: async () => capture }, new Error(EMAIL)] });
  const res = await fixture.handler(event);
  assert.equal(res.statusCode, 502);
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.logs[0].phase, 'send_welcome');
  const doc = fixture.history.docs.get(res.body.attempt_id);
  assert.equal(doc.status, 'failed');
  assert.equal(doc.capture_id, 'cap-1');
  assert.equal(doc.error_category, 'update_http_error');
  assertNoPii(fixture);
});

test('a failed attempt is not retried on redelivery', async () => {
  const fixture = setup({ responses: [{ ok: false, status: 500 }, ...ok()] });
  await fixture.handler(event);
  const again = await fixture.handler(event);
  assert.equal(again.body.reason, 'duplicate');
  assert.equal(fixture.calls.length, 1);
});

test('State write failure does not lose the delivered result; history stays authoritative', async () => {
  const fixture = setup({ current: memoryState({ failPut: new Error('state down') }) });
  const res = await fixture.handler(event);
  assert.equal(res.body.processed, true);
  assert.equal(fixture.history.docs.get(res.body.attempt_id).status, 'delivered');
  assert.equal(fixture.logs.at(-1).phase, 'state_write');
});
