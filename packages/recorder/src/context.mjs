// The context of a bug beyond video and network: what the person or agent did, in order, the build
// under test, the app's own state, links to Sentry, and a fingerprint to match the same bug found twice.
// Everything is redacted before it is stored.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { API_TYPES } from './network.mjs';
import { redact } from './testdino.mjs';

export const MAX_ACTIONS = 2000;
const MAX_APP_STATE = 20_000;
const clip = (text, size) => (text.length > size ? `${text.slice(0, size - 1)}…` : text);

// ---------------------------------------------------- in the page itself

/* Runs in the browser, in every page and frame: reports each user action as it happens. */
export function watchActions() {
  if (window.__testdinoWatching) return;
  window.__testdinoWatching = true;
  const SECRET = /pass|secret|token|otp|cvv|cvc|card|ssn|pin/i;
  const describe = (target) => {
    const el = target?.closest?.('[data-testid],a,button,input,select,textarea,label,[role]') ?? target;
    if (!el?.tagName) return { el: null, tag: 'document' };
    const name = (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.placeholder || el.alt || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const testId = el.dataset?.testid;
    const tag = el.getAttribute('role') || el.tagName.toLowerCase();
    const selector = testId ? `[data-testid="${testId}"]` : el.id ? `#${el.id}` : name ? `${el.tagName.toLowerCase()}:has-text("${name.slice(0, 40)}")` : el.tagName.toLowerCase();
    return { el, tag, label: `${tag} ${name || testId || el.id || ''}`.trim().slice(0, 120), selector: selector.slice(0, 200) };
  };
  const send = (kind, target, extra = {}) => {
    const { el, ...where } = describe(target);
    void el;
    try {
      window.__testdinoAction?.({ kind, ...where, ...extra });
    } catch {
      // The recorder is gone; the page must keep working.
    }
  };
  addEventListener('click', (event) => send('click', event.target), true);
  addEventListener('submit', (event) => send('submit', event.target), true);
  addEventListener('keydown', (event) => {
    if (['Enter', 'Escape'].includes(event.key)) send('key', event.target, { key: event.key });
  }, true);
  // Typed text is reported on every keystroke and kept once by the recorder, so text typed without leaving the field still counts.
  const value = (kind) => (event) => {
    const el = event.target;
    if (!el?.tagName) return;
    const typed = el.tagName === 'TEXTAREA' || el.isContentEditable || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'file', 'range', 'color'].includes(el.type));
    if (typed !== (kind === 'input')) return;
    const hidden = el.type === 'password' || SECRET.test(`${el.name} ${el.id} ${el.autocomplete}`);
    const text = hidden ? '[hidden]' : el.type === 'checkbox' || el.type === 'radio' ? String(el.checked) : String(el.value ?? el.innerText ?? '').slice(0, 200);
    send(kind, el, { value: text });
  };
  addEventListener('input', value('input'), true);
  addEventListener('change', value('change'), true);
}

/* Runs in the browser: the state a developer asks for first. Storage and cookie values never leave the page. */
export async function readState() {
  const keys = (pick) => {
    try {
      const store = pick();
      return Object.keys(store).slice(0, 100).map((key) => ({ key, size: (store.getItem(key) ?? '').length }));
    } catch {
      return [];
    }
  };
  let app = null;
  try {
    const hook = window.__TESTDINO_STATE__;
    const value = typeof hook === 'function' ? await hook() : hook;
    if (value !== undefined) app = JSON.stringify(value);
  } catch (error) {
    app = JSON.stringify({ error: String(error) });
  }
  return {
    url: location.href,
    title: document.title,
    version: document.querySelector('meta[name="version"],meta[name="build"],meta[name="release"]')?.content ?? null,
    localStorage: keys(() => localStorage),
    sessionStorage: keys(() => sessionStorage),
    app,
    online: navigator.onLine,
    language: navigator.language,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userAgent: navigator.userAgent,
    viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
  };
}

// ------------------------------------------------------------- cleaning

export function cleanAction(action, secrets = []) {
  const text = (value, size) => clip(redact(String(value ?? ''), secrets), size);
  return {
    kind: text(action.kind, 20),
    ...(action.label ? { label: text(action.label, 120) } : {}),
    ...(action.selector ? { selector: text(action.selector, 200) } : {}),
    ...(action.key ? { key: text(action.key, 20) } : {}),
    ...(action.value === undefined ? {} : { value: text(action.value, 200) }),
    ...(action.url ? { url: text(action.url, 2000) } : {}),
  };
}

/** Names of cookies and storage keys stay, so a missing one is visible. Their values are never read. */
export function cleanState(state, cookies = [], secrets = []) {
  if (!state) return null;
  const text = (value, size) => clip(redact(String(value ?? ''), secrets), size);
  const keys = (list) => (list ?? []).map(({ key, size }) => ({ key: text(key, 200), size }));
  let app = null;
  if (state.app) {
    const clean = redact(state.app, secrets);
    try {
      app = clean.length > MAX_APP_STATE ? { cut: true, text: clean.slice(0, MAX_APP_STATE) } : JSON.parse(clean);
    } catch {
      app = { text: clean.slice(0, MAX_APP_STATE) };
    }
  }
  return {
    url: text(state.url, 2000),
    title: text(state.title, 300),
    version: state.version ? text(state.version, 100) : null,
    localStorage: keys(state.localStorage),
    sessionStorage: keys(state.sessionStorage),
    cookies: cookies.slice(0, 100).map((c) => ({
      name: text(c.name, 200), domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite,
      ...(c.expires > 0 ? { expires: new Date(c.expires * 1000).toISOString() } : { session: true }),
    })),
    app,
    online: state.online,
    language: state.language,
    timezone: state.timezone,
    userAgent: text(state.userAgent, 300),
    viewport: state.viewport,
  };
}

// ---------------------------------------------------------------- build

/** The code under test. CI variables win, then the git checkout in the working folder. */
export function buildInfo(cwd, env = process.env) {
  const git = (...args) => {
    try {
      return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    } catch {
      return '';
    }
  };
  const fromCi = env.TESTDINO_COMMIT || env.GITHUB_SHA || env.CI_COMMIT_SHA || env.VERCEL_GIT_COMMIT_SHA || env.BUILD_VCS_NUMBER || '';
  const commit = fromCi || git('rev-parse', 'HEAD');
  const branch = env.TESTDINO_BRANCH || env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME || env.CI_COMMIT_REF_NAME || env.VERCEL_GIT_COMMIT_REF || git('rev-parse', '--abbrev-ref', 'HEAD');
  let version = env.TESTDINO_BUILD || '';
  if (!version) {
    try {
      version = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).version ?? '';
    } catch {
      // No package.json: the commit is enough.
    }
  }
  const ci = env.GITHUB_ACTIONS ? 'GitHub Actions' : env.GITLAB_CI ? 'GitLab CI' : env.CIRCLECI ? 'CircleCI' : env.JENKINS_URL ? 'Jenkins' : env.CI ? 'CI' : null;
  const runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : env.CI_JOB_URL || null;
  return {
    ...(commit ? { commit } : {}),
    ...(branch && branch !== 'HEAD' ? { branch } : {}),
    // Uncommitted changes mean the commit alone does not describe what ran.
    ...(commit && !fromCi ? { dirty: git('status', '--porcelain') !== '' } : {}),
    ...(version ? { version: String(version) } : {}),
    ...(env.TESTDINO_ENVIRONMENT ? { environment: env.TESTDINO_ENVIRONMENT } : {}),
    ...(ci ? { ci } : {}),
    ...(runUrl ? { runUrl } : {}),
    os: `${os.platform()} ${os.release()} ${os.arch()}`,
    node: process.version,
  };
}

// --------------------------------------------------------------- sentry

/**
 * What the app itself sent to Sentry while it was recorded: the trace ids on its API calls, and the
 * events it reported. Nothing is added to the app's requests, so the app behaves as it does for a user.
 */
export function sentryLinks(calls) {
  const traces = new Set();
  const events = [];
  for (const call of calls) {
    const header = call.requestHeaders?.find(([name]) => name.toLowerCase() === 'sentry-trace')?.[1];
    const trace = header?.split('-')[0];
    if (trace && /^[0-9a-f]{32}$/i.test(trace)) traces.add(trace.toLowerCase());
    if (call.method !== 'POST' || !call.request) continue;
    const [first, ...lines] = call.request.split('\n');
    let head;
    try {
      head = JSON.parse(first);
    } catch {
      continue;
    }
    // An envelope starts with one JSON line. Apps often send it through their own domain, so the URL says little.
    if (!head || typeof head !== 'object' || !(head.sent_at || head.dsn) || !(head.event_id || head.sdk || head.trace)) continue;
    const types = new Set();
    for (const line of lines.slice(0, 40)) {
      if (!line.startsWith('{"type"')) continue;
      try {
        const type = JSON.parse(line).type;
        if (typeof type === 'string') types.add(type);
      } catch {
        // A cut or binary line.
      }
    }
    if (head.trace?.trace_id) traces.add(String(head.trace.trace_id).toLowerCase());
    const project = /\/(\d+)$/.exec(String(head.dsn ?? '').split('?')[0])?.[1] ?? /\/api\/(\d+)\/envelope/.exec(call.url)?.[1];
    events.push({
      at: call.at,
      ...(head.event_id ? { eventId: head.event_id } : {}),
      types: [...types],
      ...(project ? { project } : {}),
      ...(head.trace?.release ? { release: String(head.trace.release) } : {}),
      ...(head.trace?.environment ? { environment: String(head.trace.environment) } : {}),
    });
  }
  const errors = events.filter((e) => e.eventId && (e.types.includes('event') || e.types.length === 0));
  return { traces: [...traces].slice(0, 50), errors: errors.slice(0, 50), sent: events.length };
}

// ---------------------------------------------------------- fingerprint

const shape = (pathname) => pathname.replace(/\/(\d+|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{16,})(?=\/|$)/gi, '/:id');
const pathOf = (url) => {
  try {
    return shape(new URL(url).pathname);
  } catch {
    return '';
  }
};

/**
 * The same bug found by two people gets the same id, with no model involved: the screen, the API
 * calls that failed and the errors thrown. `weak` means nothing failed technically (wrong data
 * behind a 200), so the screen alone must not be used to merge two reports. `cause` is the same
 * for one technical failure seen on different pages.
 */
export function fingerprint({ url, calls = [], logs = [] }) {
  const screen = pathOf(url);
  const failed = new Set();
  for (const call of calls) {
    if (!API_TYPES.has(call.type) || call.type === 'websocket') continue;
    const where = pathOf(call.url);
    if (where === '/favicon.ico') continue;
    if (call.error && call.error !== 'net::ERR_ABORTED') failed.add(`${call.method} ${where} ${call.error}`);
    else if (call.status >= 400) failed.add(`${call.method} ${where} ${call.status}`);
  }
  const errors = new Set();
  for (const entry of logs) {
    if (entry.type !== 'exception' && !(entry.type === 'error' && !entry.text.startsWith('Failed to load resource'))) continue;
    const line = entry.text.split('\n').find((l) => l.trim());
    if (line) errors.add(clip(line.trim().replace(/\d+/g, 'N').replace(/https?:\/\/\S+/g, 'URL'), 160));
  }
  const parts = { screen, failed: [...failed].sort().slice(0, 10), errors: [...errors].sort().slice(0, 10) };
  const weak = parts.failed.length === 0 && parts.errors.length === 0;
  const hash = (value) => createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 12);
  // `cause` leaves the screen out: one broken script or endpoint shows up on many pages.
  return { id: hash(parts), ...(weak ? { weak: true } : { cause: hash([parts.failed, parts.errors]) }), ...parts };
}

// ------------------------------------------------------------ one bundle

/** Everything an agent needs to reproduce a finished recording, small enough to read in one go. */
export function bugContext(dir) {
  const read = (name, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      return fallback;
    }
  };
  const context = read('context.json', null);
  if (!context) return null;
  const cut = (value) => (typeof value === 'string' ? clip(value, 1000) : value);
  const failedCalls = read('api.json', [])
    .filter((c) => API_TYPES.has(c.type) && ((c.error && c.error !== 'net::ERR_ABORTED') || c.status >= 400))
    .slice(0, 20)
    .map(({ at, method, url, status, error, request, response }) => ({ at, method, url, status, ...(error ? { error } : {}), ...(request ? { request: cut(request) } : {}), ...(response ? { response: cut(response) } : {}) }));
  const errors = read('console.json', []).filter((l) => l.type === 'exception' || l.type === 'error').slice(0, 20);
  const files = {};
  for (const [kind, name] of [['video', 'video.webm'], ['trace', 'trace.zip'], ['api', 'api.json'], ['console', 'console.json'], ['agent', 'claude.json'], ['context', 'context.json']]) {
    if (fs.existsSync(path.join(dir, name))) files[kind] = path.join(dir, name);
  }
  return { ...context, actions: context.actions.slice(-200), failedCalls, errors, files };
}
