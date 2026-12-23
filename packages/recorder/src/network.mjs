// Records a page's network the way Chrome DevTools shows it: headers, timing phases, sizes, protocol,
// what started each request, and WebSocket messages. Everything is redacted before it is stored.

import { redact } from './testdino.mjs';

/** The types whose bodies are kept and whose failures matter most. The rest is static files. */
export const API_TYPES = new Set(['xhr', 'fetch', 'document', 'eventsource', 'websocket']);
const SECRET_HEADER = /auth|cookie|token|secret|key|session|csrf|xsrf|signature|credential|jwt/i;
const MAX_BODY = 50_000;
const MAX_CALLS = 2000;
const MAX_MESSAGES = 200;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (text, size) => (text.length > size ? `${text.slice(0, size - 1)}…` : text);
const tenth = (ms) => Math.round(Math.max(0, ms) * 10) / 10;
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => null)]).catch(() => null);

/** Names stay, so a missing header is still visible. Values that can hold a credential do not. */
export function cleanHeaders(headers, secrets) {
  return headers
    .filter(({ name }) => !name.startsWith(':'))
    .slice(0, 60)
    .map(({ name, value }) => [clip(name, 100), SECRET_HEADER.test(name) ? '[redacted]' : clip(redact(value, secrets), 1000)]);
}

/** Playwright gives points in time, -1 when a phase did not happen. DevTools shows how long each took. */
export function phases(t) {
  const span = (from, to) => (from >= 0 && to >= from ? tenth(to - from) : 0);
  const first = [t.domainLookupStart, t.connectStart, t.requestStart].find((point) => point >= 0) ?? 0;
  const tls = t.secureConnectionStart > 0 ? span(t.secureConnectionStart, t.connectEnd) : 0;
  return {
    queued: tenth(first),
    dns: span(t.domainLookupStart, t.domainLookupEnd),
    connect: tenth(span(t.connectStart, t.connectEnd) - tls),
    tls,
    wait: span(t.requestStart, t.responseStart),
    download: span(t.responseStart, t.responseEnd),
  };
}

function frames(initiator) {
  const list = [];
  for (let stack = initiator.stack; stack && list.length < 8; stack = stack.parent) {
    for (const frame of stack.callFrames) {
      if (list.length < 8) list.push({ fn: frame.functionName || '(anonymous)', url: frame.url, line: frame.lineNumber + 1 });
    }
  }
  return list;
}

/**
 * @param {{ context: import('@playwright/test').BrowserContext, started: number, secrets: string[] }} options
 * `secrets` is read on every call, so a value the agent uses later is removed from then on.
 */
export function networkLog({ context, started, secrets }) {
  const calls = [];
  const open = new Map();
  const pending = new Set();
  const extra = new Map(); // what only the DevTools protocol knows, by "METHOD url", oldest first
  const now = () => Date.now() - started;
  const cleanUrl = (url) => clip(redact(url.startsWith('data:') ? url.slice(0, 80) : url, secrets), 2000);
  const body = (call, name, text) => {
    if (!text) return;
    const clean = redact(text, secrets);
    call[name] = clean.slice(0, MAX_BODY);
    if (clean.length > MAX_BODY) call[`${name}Cut`] = true;
  };
  const add = (call) => {
    if (calls.length < MAX_CALLS) calls.push(call);
  };

  async function devtools(page) {
    const client = await context.newCDPSession(page);
    const byId = new Map();
    client.on('Network.requestWillBeSent', ({ requestId, request, initiator }) => {
      const key = `${request.method} ${request.url}`;
      const entry = { initiator };
      byId.set(requestId, entry);
      extra.set(key, [...(extra.get(key) ?? []), entry]);
    });
    client.on('Network.responseReceived', ({ requestId, response }) => {
      const entry = byId.get(requestId);
      if (!entry) return;
      entry.status = response.status;
      entry.protocol = response.protocol;
      entry.remote = response.remoteIPAddress ? `${response.remoteIPAddress}:${response.remotePort}` : undefined;
      entry.cached = response.fromDiskCache || response.fromPrefetchCache;
    });
    client.on('Network.requestServedFromCache', ({ requestId }) => {
      const entry = byId.get(requestId);
      if (entry) entry.cached = true;
    });
    await client.send('Network.enable');
  }

  function describe(request, at) {
    const key = `${request.method()} ${request.url().split('#')[0]}`;
    const entry = extra.get(key)?.shift();
    const call = { at: tenth(at), method: request.method(), url: cleanUrl(request.url()), type: request.resourceType(), status: 0, ms: 0 };
    body(call, 'request', request.postData());
    if (entry) {
      call.status = entry.status ?? 0;
      const stack = frames(entry.initiator).map((f) => ({ ...f, fn: clip(f.fn, 100), url: clip(redact(f.url, secrets), 500) }));
      call.initiator = {
        type: entry.initiator.type,
        ...(stack[0] ? { stack } : entry.initiator.url ? { stack: [{ fn: '', url: clip(redact(entry.initiator.url, secrets), 500), line: (entry.initiator.lineNumber ?? 0) + 1 }] } : {}),
      };
      if (entry.protocol) call.protocol = entry.protocol;
      if (entry.remote) call.remote = entry.remote;
      if (entry.cached) call.cached = true;
    }
    return call;
  }

  function settle(request, read) {
    if (!open.has(request)) return;
    const at = open.get(request);
    const ended = now();
    const job = (async () => {
      const call = describe(request, at);
      call.ms = tenth(ended - at);
      try {
        const timing = request.timing();
        if (timing.startTime > 0) call.at = tenth(timing.startTime - started);
        if (timing.responseEnd > 0) {
          call.ms = tenth(timing.responseEnd);
          call.timing = phases(timing);
        }
        call.requestHeaders = cleanHeaders((await within(request.headersArray(), 1000)) ?? [], secrets);
        await read(call);
      } catch {
        // A body is gone after a navigation; the call itself still counts.
      }
      add(call);
      open.delete(request);
    })();
    pending.add(job);
    job.finally(() => pending.delete(job));
  }

  async function readResponse(request, call) {
    const response = await request.response();
    if (!response) return;
    call.status = response.status();
    if (response.statusText()) call.statusText = clip(response.statusText(), 100);
    const headers = (await within(response.headersArray(), 1000)) ?? [];
    call.responseHeaders = cleanHeaders(headers, secrets);
    const mime = (response.headers()['content-type'] ?? '').split(';')[0];
    if (mime) call.mime = clip(mime, 100);
    if (response.fromServiceWorker()) call.cached = true;
    const sizes = await within(request.sizes(), 1000);
    if (sizes) call.size = Math.max(0, sizes.responseHeadersSize) + Math.max(0, sizes.responseBodySize);
    // A page's own HTML can hold tokens in places no rule knows, so only its headers are kept.
    if (API_TYPES.has(call.type) && call.type !== 'document' && /json|text|xml|javascript|urlencoded/.test(mime)) {
      body(call, 'response', await within(response.text(), 2000));
    }
  }

  return {
    calls,

    async track(page) {
      page.on('request', (request) => {
        if (!request.url().startsWith('data:') && !request.url().startsWith('blob:')) open.set(request, now());
      });
      page.on('requestfinished', (request) => settle(request, (call) => readResponse(request, call)));
      page.on('requestfailed', (request) =>
        settle(request, async (call) => {
          call.error = clip(request.failure()?.errorText ?? 'failed', 300);
        })
      );
      page.on('websocket', (socket) => {
        const call = { at: now(), method: 'GET', url: cleanUrl(socket.url()), type: 'websocket', status: 101, ms: 0, pending: true, messages: [] };
        add(call);
        const message = (dir) => ({ payload }) => {
          if (call.messages.length === MAX_MESSAGES) call.messages.shift();
          const text = typeof payload === 'string' ? clip(redact(payload, secrets), 2000) : `Binary, ${payload.length} bytes`;
          call.messages.push({ at: now(), dir, text });
        };
        socket.on('framesent', message('sent'));
        socket.on('framereceived', message('received'));
        socket.on('socketerror', (error) => (call.error = clip(redact(error, secrets), 300)));
        socket.on('close', () => {
          call.ms = now() - call.at;
          delete call.pending;
        });
      });
      await devtools(page).catch(() => {}); // without it only the initiator, protocol and address are missing
    },

    /** Waits until API calls are quiet for 400 ms, at most 5 s. */
    async quiet() {
      const limit = Date.now() + 5000;
      for (let calm = 0; calm < 4 && Date.now() < limit; ) {
        await sleep(100);
        const busy = [...open.keys()].some((request) => ['xhr', 'fetch', 'document'].includes(request.resourceType()));
        calm = busy ? 0 : calm + 1;
      }
      await Promise.race([Promise.allSettled([...pending]), sleep(2500)]);
    },

    /** Requests that never ended, such as an event stream, still belong in the log. */
    finish() {
      for (const [request, at] of open) add({ ...describe(request, at), ms: tenth(now() - at), pending: true });
      for (const call of calls) if (call.type === 'websocket' && call.pending) call.ms = now() - call.at;
      return calls.sort((a, b) => a.at - b.at);
    },
  };
}

/** The live view needs the list, not the headers: the full log is a file once the recording ends. */
export function forStep(calls) {
  const api = calls.filter((c) => API_TYPES.has(c.type)).slice(-30);
  const files = calls.filter((c) => !API_TYPES.has(c.type)).slice(-30);
  return [...api, ...files]
    .sort((a, b) => a.at - b.at)
    .map(({ at, method, url, type, status, ms, mime, size, timing, request, response, error, pending }) => ({
      at, method, url: clip(url, 1000), type, status, ms,
      ...(mime ? { mime } : {}),
      ...(size === undefined ? {} : { size }),
      ...(timing ? { timing } : {}),
      ...(pending ? { pending } : {}),
      ...(error ? { error } : {}),
      ...(request ? { request: clip(request, 1000) } : {}),
      ...(response ? { response: clip(response, 1000) } : {}),
    }));
}
