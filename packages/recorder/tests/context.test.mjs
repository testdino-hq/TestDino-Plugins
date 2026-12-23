import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildInfo, cleanAction, cleanState, fingerprint, sentryLinks } from '../src/context.mjs';

const call = (over) => ({ at: 1, method: 'GET', url: 'https://shop.test/api/cart', type: 'fetch', status: 200, ms: 5, ...over });

test('the same failure on two different records gets one fingerprint', () => {
  const a = fingerprint({ url: 'https://shop.test/orders/101', calls: [call({ method: 'POST', url: 'https://shop.test/api/orders/101/pay', status: 500 })], logs: [{ type: 'exception', text: 'TypeError: total of order 101 is undefined\n at x' }] });
  const b = fingerprint({ url: 'https://shop.test/orders/2077?tab=1', calls: [call({ method: 'POST', url: 'https://shop.test/api/orders/2077/pay', status: 500 })], logs: [{ type: 'exception', text: 'TypeError: total of order 2077 is undefined\n at y' }] });
  assert.equal(a.id, b.id);
  assert.deepEqual(a.failed, ['POST /api/orders/:id/pay 500']);
  assert.equal(a.weak, undefined);
});

test('a different failing call is a different fingerprint', () => {
  const a = fingerprint({ url: 'https://shop.test/cart', calls: [call({ status: 500 })] });
  const b = fingerprint({ url: 'https://shop.test/cart', calls: [call({ status: 404 })] });
  assert.notEqual(a.id, b.id);
});

test('wrong data behind a 200 is marked weak, and noise is ignored', () => {
  const print = fingerprint({
    url: 'https://shop.test/cart',
    calls: [call({}), call({ error: 'net::ERR_ABORTED' }), call({ url: 'https://shop.test/favicon.ico', type: 'document', status: 404 }), call({ type: 'image', status: 404 })],
    logs: [{ type: 'error', text: 'Failed to load resource: 404' }, { type: 'log', text: 'hello' }],
  });
  assert.equal(print.weak, true);
  assert.deepEqual([print.failed, print.errors], [[], []]);
});

test('Sentry: trace ids from API calls and error events from envelopes, also through a tunnel', () => {
  const envelope = ['{"event_id":"9ec79c33ec9942ab8353589fcb2e04dc","sent_at":"2026-12-23T10:00:00Z","dsn":"https://pub@o1.ingest.sentry.io/4501","trace":{"trace_id":"AAAABBBBCCCCDDDDEEEEFFFF00001111","release":"web@2.4.1"}}', '{"type":"event","length":41}', '{"message":"boom"}'].join('\n');
  const links = sentryLinks([
    call({ requestHeaders: [['Sentry-Trace', '0123456789abcdef0123456789abcdef-0123456789abcdef-1']] }),
    call({ requestHeaders: [['sentry-trace', 'not-a-trace']] }),
    call({ method: 'POST', url: 'https://shop.test/monitoring', request: envelope }),
    call({ method: 'POST', url: 'https://o1.ingest.sentry.io/api/4501/envelope/', request: '{"sent_at":"x","sdk":{"name":"js"}}\n{"type":"session"}\n{}' }),
    call({ method: 'POST', request: '{"event_id":"not sentry","total":9}' }),
    call({ method: 'POST', request: 'a=1&b=2' }),
  ]);
  assert.deepEqual(links.traces, ['0123456789abcdef0123456789abcdef', 'aaaabbbbccccddddeeeeffff00001111']);
  assert.deepEqual(links.errors, [{ at: 1, eventId: '9ec79c33ec9942ab8353589fcb2e04dc', types: ['event'], project: '4501', release: 'web@2.4.1' }]);
  assert.equal(links.sent, 2);
});

test('an action loses secrets and keeps what a person needs to repeat it', () => {
  const action = cleanAction({ kind: 'change', label: 'input Email', selector: '#email', value: 'note hunter2-long here', extra: 'dropped' }, ['hunter2-long']);
  assert.deepEqual(action, { kind: 'change', label: 'input Email', selector: '#email', value: 'note [redacted] here' });
});

test('state keeps names and sizes, never cookie values, and redacts what the app exposes', () => {
  const state = cleanState(
    { url: 'https://shop.test/cart?token=hunter2-long', title: 'Cart', version: '2.4.1', localStorage: [{ key: 'cart-id', size: 5 }], sessionStorage: [], app: '{"cart":{"total":600},"apiToken":"hunter2-long"}', online: true, userAgent: 'UA', viewport: { width: 1, height: 1, scale: 1 } },
    [{ name: 'sid', value: 'hunter2-long', domain: 'shop.test', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', expires: -1 }],
  );
  assert.doesNotMatch(JSON.stringify(state), /hunter2/);
  assert.deepEqual(state.app, { cart: { total: 600 }, apiToken: '[redacted]' });
  assert.deepEqual(state.cookies, [{ name: 'sid', domain: 'shop.test', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', session: true }]);
  assert.equal(cleanState(null), null);
});

test('state the app exposes that is too large is cut, not dropped', () => {
  const state = cleanState({ app: JSON.stringify({ rows: 'x'.repeat(30_000) }) });
  assert.equal(state.app.cut, true);
  assert.equal(state.app.text.length, 20_000);
});

test('build info prefers CI variables and needs no git checkout', () => {
  const build = buildInfo('/', { GITHUB_SHA: 'abc123', GITHUB_REF_NAME: 'main', GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '7', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'a/b', TESTDINO_BUILD: '2.4.1', TESTDINO_ENVIRONMENT: 'staging' });
  assert.deepEqual({ ...build, os: undefined, node: undefined }, { commit: 'abc123', branch: 'main', version: '2.4.1', environment: 'staging', ci: 'GitHub Actions', runUrl: 'https://github.com/a/b/actions/runs/7', os: undefined, node: undefined });
});

test('an error whose first line is empty still counts', () => {
  const print = fingerprint({ url: 'https://shop.test/p', logs: [{ type: 'exception', text: "\n  SyntaxError: Unexpected token '<'\n at x" }, { type: 'exception', text: '' }] });
  assert.deepEqual(print.errors, ["SyntaxError: Unexpected token '<'"]);
});

test('one failure seen on two pages has two ids and one cause', () => {
  const logs = [{ type: 'exception', text: "SyntaxError: Unexpected token '<'" }];
  const a = fingerprint({ url: 'https://shop.test/product/gopro', logs });
  const b = fingerprint({ url: 'https://shop.test/product/sandisk', logs });
  assert.notEqual(a.id, b.id);
  assert.equal(a.cause, b.cause);
  assert.equal(fingerprint({ url: 'https://shop.test/cart' }).cause, undefined);
});
