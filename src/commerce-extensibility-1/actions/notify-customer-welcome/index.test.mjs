import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMain } from './index.ts';

const defaultUrl = 'https://aisenseapi.com/services/v1/webhook_capture';
const event = { data: { value: { id: 42, email: 'sensitive@example.com', created_at: '2026-12-16 12:00:00', updated_at: '2026-12-16 12:00:00' } } };
const capture = { capture_id: 'cap-1', update_url: 'https://updates.example.org/update' };

function setup(config = null, responses = [{ ok: true, json: async () => capture }, { ok: true }]) {
  const calls = [];
  const logs = [];
  let initCount = 0;
  const handler = createMain({
    init: async () => { initCount++; },
    read: async () => ({ config }),
    post: async (...args) => { calls.push(args); const result = responses[calls.length - 1]; if (result instanceof Error) throw result; return result; },
    log: entry => logs.push(entry),
  });
  return { handler, calls, logs, get initCount() { return initCount; } };
}

test('new customer uses schema default, sends event timestamp, and returns capture id', async () => {
  const fixture = setup();
  assert.deepEqual(await fixture.handler(event), { statusCode: 200, body: { capture_id: 'cap-1' } });
  assert.equal(fixture.initCount, 1);
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.calls[0][0], defaultUrl);
  assert.equal(fixture.calls[0][1].method, 'POST');
  assert.equal(fixture.calls[0][1].body, '');
  assert.equal(fixture.calls[1][0], capture.update_url);
  assert.deepEqual(JSON.parse(fixture.calls[1][1].body), { email: 'sensitive@example.com', created_at: event.data.value.created_at });
});

test('merchant override is used for capture session', async () => {
  const fixture = setup({ value: 'https://merchant.example.org/capture' });
  assert.equal((await fixture.handler(event)).statusCode, 200);
  assert.equal(fixture.calls[0][0], 'https://merchant.example.org/capture');
});

test('customer update is skipped before reading config or calling service', async () => {
  const fixture = setup();
  const updated = { data: { value: { ...event.data.value, updated_at: '2026-12-17 12:00:00' } } };
  assert.deepEqual(await fixture.handler(updated), { statusCode: 200, body: { skipped: true, reason: 'customer_updated' } });
  assert.equal(fixture.initCount, 0);
  assert.equal(fixture.calls.length, 0);
});

test('invalid event skips without leaking email', async () => {
  const fixture = setup();
  assert.equal((await fixture.handler({ data: { value: { ...event.data.value, created_at: '' } } })).body.reason, 'invalid_payload');
  assert.equal(fixture.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(fixture.logs), /sensitive@example.com/);
});

test('invalid or empty override skips and logs configuration error', async () => {
  for (const value of ['', 'not-a-url', 'http://insecure.example.org']) {
    const fixture = setup({ value });
    assert.deepEqual(await fixture.handler(event), { statusCode: 200, body: { skipped: true, reason: 'configuration_error' } });
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.logs[0].phase, 'config_validation');
  }
});

test('config read failure skips and logs safely', async () => {
  const logs = [];
  const handler = createMain({ init: async () => {}, read: async () => { throw new Error('secret sensitive@example.com'); }, log: entry => logs.push(entry) });
  assert.equal((await handler(event)).body.reason, 'configuration_error');
  assert.doesNotMatch(JSON.stringify(logs), /sensitive@example.com/);
});

test('capture HTTP failure does not retry or leak PII', async () => {
  const fixture = setup(null, [{ ok: false, status: 503 }]);
  assert.deepEqual(await fixture.handler(event), { statusCode: 502, body: { error: 'welcome_service_error' } });
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.logs[0].phase, 'capture_session');
  assert.doesNotMatch(JSON.stringify(fixture.logs), /sensitive@example.com/);
});

test('second POST failure does not retry', async () => {
  const fixture = setup(null, [{ ok: true, json: async () => capture }, new Error('sensitive@example.com')]);
  assert.equal((await fixture.handler(event)).statusCode, 502);
  assert.equal(fixture.calls.length, 2);
  assert.equal(fixture.logs[0].phase, 'send_welcome');
  assert.doesNotMatch(JSON.stringify(fixture.logs), /sensitive@example.com/);
});
