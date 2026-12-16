import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanHeaders, forStep, phases } from '../skills/bugbash/scripts/network.mjs';

test('credential headers keep their name and lose their value', () => {
  const secret = ['Authorization', 'Cookie', 'set-cookie', 'X-Api-Key', 'x-csrf-token', 'X-Session-Id', 'x-amz-signature'];
  for (const name of secret) assert.deepEqual(cleanHeaders([{ name, value: 'abc' }], []), [[name, '[redacted]']]);
});

test('other headers stay, without known secrets or HTTP/2 pseudo headers', () => {
  const headers = [{ name: ':authority', value: 'shop.test' }, { name: 'accept', value: '*/*' }, { name: 'x-user', value: 'id hunter2secret' }];
  assert.deepEqual(cleanHeaders(headers, ['hunter2secret']), [['accept', '*/*'], ['x-user', 'id [redacted]']]);
});

test('phases: a new secure connection', () => {
  const timing = { domainLookupStart: 1, domainLookupEnd: 3, connectStart: 3, secureConnectionStart: 8, connectEnd: 20, requestStart: 21, responseStart: 61, responseEnd: 66 };
  assert.deepEqual(phases(timing), { queued: 1, dns: 2, connect: 5, tls: 12, wait: 40, download: 5 });
});

test('phases: a reused connection has only waiting and download', () => {
  const timing = { domainLookupStart: -1, domainLookupEnd: -1, connectStart: -1, secureConnectionStart: -1, connectEnd: -1, requestStart: 0.5, responseStart: 10.5, responseEnd: 11 };
  assert.deepEqual(phases(timing), { queued: 0.5, dns: 0, connect: 0, tls: 0, wait: 10, download: 0.5 });
});

test('a step keeps its API calls when a page loads many files, without headers', () => {
  const file = (at) => ({ at, method: 'GET', url: 'https://a.test/x.js', type: 'script', status: 200, ms: 1, requestHeaders: [['a', 'b']] });
  const api = { at: 5, method: 'GET', url: 'https://a.test/api', type: 'fetch', status: 500, ms: 1, response: 'x'.repeat(5000) };
  const calls = forStep([api, ...Array.from({ length: 200 }, (_, i) => file(i + 10))]);
  assert.equal(calls.length, 31);
  assert.equal(calls[0].status, 500);
  assert.equal(calls[0].response.length, 1000);
  assert.ok(calls.every((c) => !c.requestHeaders));
});
