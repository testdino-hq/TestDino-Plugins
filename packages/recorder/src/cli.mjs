#!/usr/bin/env node
// A browser that records everything: video, a screenshot per step, every user action, API calls,
// console, trace, app state, the build under test, Sentry links and the agent's own log, sent to a
// TestDino session while the steps run. Prints one JSON object.
// Needs @playwright/test in the current project. Commands are listed in HELP.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bugContext, buildInfo, cleanAction, cleanState, fingerprint, MAX_ACTIONS, readState, sentryLinks, watchActions } from './context.mjs';
import { API_TYPES, forStep, networkLog } from './network.mjs';
import { agentLog, connect, loadPlaywright, profileDir, redact, requireProfile, UsageError } from './testdino.mjs';

// Shown under the name it was run as: record.mjs inside the plugin, testdino-recorder from npm.
const NAME = path.basename(process.argv[1] ?? 'testdino-recorder');
const HELP = `login    --profile <name> --url <url>
start    --session <SES-id> --title <text> --url <url> [--flow <text>] [--profile <name>] [--headed] [--previous <recording>] [--size 1280x720] [--idle <minutes>]
step     <recording> "<what this step does>" < code.js
mark-bug <recording> "<what is broken>" --expected <text> --actual <text> [--severity low|medium|high|critical]
unpin-bug <recording> <bug number>
finish   <recording> --status passed|failed|blocked --expected <text> --actual <text>
open
context  <recording>
rerun    <recording> --session <SES-id> [--url <url>] [--profile <name>]
feedback --session <SES-id>
address  <recording> <comment> --session <SES-id> --by <passed recording> --reply <text>
log      --session <SES-id>`.split('\n').map((line) => `${NAME} ${line}`).join('\n');

const HOME = '.testdino';
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const VIEWPORT = { width: 1280, height: 720 };
const SLOW_MS = 3000;
const IDLE_MINUTES = 15;
const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => null)]).catch(() => null);
const clip = (text, size) => (text.length > size ? `${text.slice(0, size - 1)}…` : text);

function workDir(cwd, ...parts) {
  const home = path.join(cwd, HOME);
  fs.mkdirSync(path.join(home, 'recordings'), { recursive: true });
  const ignore = path.join(home, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, 'recordings/\nfeedback/\n');
  return path.join(home, ...parts);
}

// ---------------------------------------------------- in the page itself

/* Runs in the browser: named elements and where they are, in percent of the viewport. */
function visibleElements() {
  const list = [];
  const query = '[data-testid],a,button,input,select,textarea,label,h1,h2,h3,[role],p,td,th,li,img';
  for (const el of document.querySelectorAll(query)) {
    const box = el.getBoundingClientRect();
    if (box.width < 4 || box.height < 4 || box.bottom < 0 || box.right < 0 || box.top > innerHeight || box.left > innerWidth) continue;
    const name = (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.innerText || el.placeholder || el.alt || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const testId = el.dataset?.testid;
    if (!name && !testId && !el.id) continue;
    const tag = el.getAttribute('role') || el.tagName.toLowerCase();
    const selector = testId ? `[data-testid="${testId}"]` : el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}:has-text("${name.slice(0, 40)}")`;
    list.push({
      x: (box.left / innerWidth) * 100, y: (box.top / innerHeight) * 100,
      w: (box.width / innerWidth) * 100, h: (box.height / innerHeight) * 100,
      label: `${tag} ${name || testId || el.id}`.slice(0, 120), selector: selector.slice(0, 200),
    });
    if (list.length === 120) break;
  }
  return list;
}

// -------------------------------------------------------------- recorder

async function openRecorder({ cwd, id, session, url, profile, headed, size, secrets }) {
  const { chromium, expect } = loadPlaywright(cwd);
  const dir = workDir(cwd, 'recordings', id);
  fs.mkdirSync(dir, { recursive: true });
  const viewport = size ?? VIEWPORT;
  const options = { viewport, recordVideo: { dir, size: viewport } };
  let browser = null;
  let context;
  if (profile) {
    context = await chromium.launchPersistentContext(requireProfile(profile), { channel: 'chrome', headless: !headed, ...options });
  } else {
    browser = await chromium.launch({ headless: !headed });
    context = await browser.newContext(options);
  }
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
  const page = context.pages()[0] ?? (await context.newPage());
  const started = Date.now();
  page.setDefaultTimeout(8000);

  const now = () => Date.now() - started;
  const clean = (text, max) => clip(redact(text, secrets), max);
  const network = networkLog({ context, started, secrets });
  const { calls } = network;
  const logs = [];
  const notes = [];
  const actions = [];
  const bugs = [];
  let pinned = 0; // numbers are never used twice, so a removed bug leaves a gap
  const steps = [];
  let count = 0;
  const act = (action) => {
    const last = actions.at(-1);
    if (action.kind === 'navigate' && last?.kind === 'navigate' && last.url === cleanAction(action, secrets).url) return; // a redirect to itself
    if (action.kind === 'input' && last?.kind === 'input' && last.step === count && last.selector === action.selector) {
      last.value = cleanAction(action, secrets).value; // one entry per field, with the text as it ended
      return;
    }
    if (actions.length < MAX_ACTIONS) actions.push({ at: now(), step: count, ...cleanAction(action, secrets) });
  };
  // Every click, input and key press, also the ones a step's code never names and the ones a person makes in a headed window.
  await context.exposeBinding('__testdinoAction', (_source, action) => act(action ?? {}));
  await context.addInitScript(watchActions);
  const browserName = `Chromium ${context.browser()?.version() ?? ''}`.trim();

  const track = async (target) => {
    target.on('framenavigated', (frame) => {
      if (frame === target.mainFrame() && frame.url() !== 'about:blank') act({ kind: 'navigate', url: frame.url() });
    });
    target.on('console', (message) => {
      const { url: file, lineNumber } = message.location();
      logs.push({ at: now(), type: message.type(), text: clean(message.text(), 1000), ...(file ? { source: clean(`${file}:${lineNumber + 1}`, 500) } : {}) });
    });
    target.on('pageerror', (error) => {
      // A syntax error has a stack that does not start with its message, or no stack at all.
      const stack = error.stack ?? '';
      const text = stack.includes(error.message) ? stack : `${error.name ?? 'Error'}: ${error.message}\n${stack}`;
      logs.push({ at: now(), type: 'exception', text: clean(text.trim(), 1000) });
    });
    target.on('dialog', (dialog) => {
      if (target.listenerCount('dialog') > 1) return;
      notes.push(`Dialog: ${clean(dialog.message(), 200)}`);
      void (dialog.type() === 'alert' ? dialog.accept() : dialog.dismiss());
    });
    await network.track(target);
  };
  await track(page);
  context.on('page', (other) => {
    if (other === page) return;
    void track(other);
    notes.push('A new tab opened');
  });

  let sentCalls = 0;
  let sentLogs = 0;

  async function step(title, code) {
    count += 1;
    const n = count;
    const at = now();
    let error;
    let value;
    try {
      const AsyncFunction = (async () => {}).constructor;
      const env = (name) => {
        const secret = process.env[name];
        if (!secret) throw new Error(`${name} is not set in the environment`);
        if (!secrets.includes(secret)) secrets.push(secret);
        return secret;
      };
      const run = new AsyncFunction('page', 'context', 'expect', 'env', code);
      value = await Promise.race([run(page, context, expect, env), sleep(60_000).then(() => { throw new Error('The step took longer than 60 s'); })]);
    } catch (cause) {
      error = clean(String(cause?.message ?? cause).replace(/\u001b\[[0-9;]*m/g, ''), 2000);
    }
    const ms = now() - at;
    await network.quiet();
    const shot = await page.screenshot({ timeout: 10_000 }).catch(() => null);
    if (shot) fs.writeFileSync(path.join(dir, `step-${n}.png`), shot);
    const api = calls.slice(sentCalls);
    const log = logs.slice(sentLogs);
    sentCalls = calls.length;
    sentLogs = logs.length;

    const signals = notes.splice(0);
    for (const call of api) {
      const { pathname } = new URL(call.url);
      if (pathname === '/favicon.ico') continue;
      const where = `${call.method} ${pathname}`;
      if (call.error && call.error !== 'net::ERR_ABORTED') signals.push(`${where} failed: ${call.error}`);
      else if (call.status >= 400) signals.push(`${where} returned ${call.status}`);
      else if (call.ms > SLOW_MS && !call.pending && call.type !== 'websocket') signals.push(`${where} took ${(call.ms / 1000).toFixed(1)} s`);
    }
    for (const entry of log) {
      if (entry.type === 'exception') signals.push(`Uncaught error: ${entry.text.split('\n')[0]}`);
      else if (entry.type === 'error' && !entry.text.startsWith('Failed to load resource')) signals.push(`Console error: ${entry.text.split('\n')[0]}`);
    }
    const record = {
      n,
      title: clean(title, 300),
      code: clean(code.trim(), 4000),
      url: clean(page.url(), 2000),
      at,
      ms,
      ok: !error,
      ...(error ? { error } : {}),
      signals: [...new Set(signals)].slice(0, 20).map((s) => clip(s, 300)),
      api: forStep(api),
      console: log.slice(-30),
      elements: (await page.evaluate(visibleElements).catch(() => [])).map((e) => ({ ...e, label: clean(e.label, 120) })),
    };
    const { elements, api: stepApi, console: stepConsole, ...kept } = record;
    steps.push(kept);
    const tree = await page.locator('body').ariaSnapshot({ timeout: 3000 }).catch(() => '');
    return { record, shot, value, page: clean(tree, 8000) };
  }

  /** Storage keys, cookie names and what the app itself exposes. */
  async function snapshot() {
    const state = await within(page.evaluate(readState), 5000);
    const cookies = (await within(context.cookies(), 3000)) ?? [];
    return cleanState(state, cookies, secrets);
  }

  /** A bug, pinned to this moment: the whole recording stays one piece, so the steps that led here are never cut off. */
  async function mark({ title, expected, actual, severity }) {
    pinned += 1;
    const n = pinned;
    const shot = await page.screenshot({ timeout: 10_000 }).catch(() => null);
    const file = path.join(dir, `bug-${n}.png`);
    if (shot) fs.writeFileSync(file, shot);
    const tree = await page.locator('body').ariaSnapshot({ timeout: 3000 }).catch(() => '');
    const bug = {
      n, at: now(), step: count,
      title: clean(title, 300), expected: clean(expected, 2000), actual: clean(actual, 2000),
      ...(severity ? { severity } : {}),
      url: clean(page.url(), 2000),
      fingerprint: fingerprint({ url: page.url(), calls, logs }),
      page: clean(tree, 8000),
      state: await snapshot(),
    };
    bugs.push(bug);
    return { bug, shot, file: shot ? file : null };
  }

  /** A bug pinned by mistake. The steps and the video stay as they are: only the claim goes. */
  function unmark(n) {
    const index = bugs.findIndex((bug) => bug.n === n);
    if (index < 0) throw new Error(`This recording has no bug ${n}. It has: ${bugs.map((bug) => bug.n).join(', ') || 'none'}`);
    const [bug] = bugs.splice(index, 1);
    fs.rmSync(path.join(dir, `bug-${n}.png`), { force: true });
    return bug;
  }

  async function close() {
    await sleep(700); // the last state stays on screen for a moment
    const durationMs = now();
    const state = await snapshot();
    const finalUrl = page.url();
    const all = network.finish();
    const log = JSON.stringify(all);
    const trace = path.join(dir, 'trace.zip');
    await context.tracing.stop({ path: trace });
    const video = page.video();
    await context.close();
    await browser?.close();
    const videoFile = path.join(dir, 'video.webm');
    if (video) fs.renameSync(await video.path(), videoFile);
    fs.writeFileSync(path.join(dir, 'api.json'), log);
    fs.writeFileSync(path.join(dir, 'console.json'), JSON.stringify(logs, null, 2));
    return { durationMs, dir, video: videoFile, trace, state, calls: all, logs, finalUrl };
  }

  return { id, session, dir, started, step, mark, unmark, close, steps, actions, bugs, viewport, browserName, page, url, count: () => count, where: () => clean(page.url(), 2000) };
}

// --------------------------------------------- the background process

/** One process per recording keeps the browser open between commands. */
async function serve(configFile) {
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  fs.rmSync(configFile);
  const client = connect();
  const secrets = [...(client?.secrets ?? [])];
  const recorder = await openRecorder({ ...config, secrets });
  const { id, session } = config;
  const uploads = [];
  const problems = [];
  // In order, in the background: the agent does not wait for uploads between steps.
  let queue = Promise.resolve();
  const enqueue = (what, job, list = problems) => {
    queue = queue.then(job).catch((error) => list.push(`${what}: ${error.message}`));
    uploads.push(queue);
  };
  const notes = [];
  const build = buildInfo(config.cwd);
  let finished = null;

  /** One file with the whole context of the recording. Written on this machine first, so it exists with or without TestDino. */
  function writeContext({ status, expected, actual, durationMs, state, calls, logs, finalUrl }) {
    const context = {
      recorder: VERSION,
      recording: id,
      session,
      title: redact(config.title ?? '', secrets),
      ...(config.flow ? { flow: redact(config.flow, secrets) } : {}),
      startUrl: redact(config.url, secrets),
      startedAt: new Date(recorder.started).toISOString(),
      durationMs,
      result: { status, expected, actual },
      build,
      browser: { name: recorder.browserName, viewport: recorder.viewport, signedIn: Boolean(config.profile) },
      steps: recorder.steps,
      actions: recorder.actions,
      bugs: recorder.bugs,
      ...(status === 'failed' ? { fingerprint: fingerprint({ url: finalUrl, calls, logs }) } : {}),
      sentry: sentryLinks(calls),
      state,
    };
    const file = path.join(recorder.dir, 'context.json');
    fs.writeFileSync(file, JSON.stringify(context, null, 2));
    return file;
  }

  const handlers = {
    async step({ title, code }) {
      const { record, shot, value, page } = await recorder.step(title, code);
      if (client) {
        enqueue(`step ${record.n}`, async () => {
          const screenshot = shot ? await client.upload(session, id, shot, 'image/png') : null;
          await client.request('POST', `${client.recording(session, id)}/steps`, { ...record, screenshot });
        });
      }
      return {
        step: record.n,
        ok: record.ok,
        ...(record.error ? { error: record.error } : {}),
        signals: record.signals,
        url: record.url,
        ...(value === undefined ? {} : { value: redact(JSON.stringify(value), secrets).slice(0, 4000) }),
        api: record.api.filter((c) => API_TYPES.has(c.type)).map((c) => `${c.method} ${clip(c.url, 160)} ${c.error ?? c.status} ${c.ms}ms`),
        screenshot: path.join(recorder.dir, `step-${record.n}.png`),
        page,
      };
    },
    async bug({ title, expected, actual, severity }) {
      const { bug, shot, file } = await recorder.mark({ title, expected, actual, severity });
      if (client && shot) enqueue(`bug ${bug.n}`, async () => (bug.screenshot = await client.upload(session, id, shot, 'image/png')));
      return {
        bug: bug.n, step: bug.step, fingerprint: bug.fingerprint, screenshot: file,
        next: `Keep testing in this recording, or finish it with --status failed. Each bug is in its context file.`,
      };
    },
    async unbug({ n }) {
      await queue; // its screenshot may still be uploading
      const bug = recorder.unmark(n);
      return { removed: bug.n, title: bug.title, bugs: recorder.bugs.map((b) => ({ bug: b.n, title: b.title })) };
    },
    async status() {
      return { recording: id, title: config.title, session, steps: recorder.count(), bugs: recorder.bugs.map((b) => ({ bug: b.n, title: b.title })), url: recorder.where(), openForMs: Date.now() - recorder.started, idleMinutes: config.idle };
    },
    finish(input) {
      // A second finish, or one that races the idle timer, gets the first result.
      finished ??= finish(input);
      return finished;
    },
  };

  async function finish({ status, expected, actual, agentSession = process.env.CLAUDE_CODE_SESSION_ID }) {
    expected = redact(expected, secrets);
    actual = redact(actual, secrets);
    await queue; // bug screenshots get their address before the context file is written
    const { durationMs, dir, video, trace, ...evidence } = await recorder.close();
    const contextFile = writeContext({ status, expected, actual, durationMs, ...evidence });
    // What the agent tried, expected and saw while this recording ran.
    const entries = agentLog({ from: recorder.started - 5000, secrets, sessionId: agentSession });
    if (entries.length) fs.writeFileSync(path.join(dir, 'claude.json'), JSON.stringify(entries));
    const local = { recording: id, status, files: dir, context: contextFile, bugs: recorder.bugs.length };
    if (!client) return { ...local, uploaded: false, reason: 'TESTDINO_PAT and TESTDINO_PROJECT_ID are not set. Everything is on this machine only.' };
    const file = (kind, name, mimeType, from) =>
      enqueue(name, () => client.addFile(session, id, { kind, name, mimeType, bytes: typeof from === 'string' ? fs.readFileSync(from) : from }));
    file('video', 'video.webm', 'video/webm', video);
    file('api', 'api.json', 'application/json', path.join(dir, 'api.json'));
    file('console', 'console.json', 'application/json', path.join(dir, 'console.json'));
    // A TestDino server that does not know this kind of file yet must not fail the whole recording.
    enqueue('context.json', () => client.addFile(session, id, { kind: 'context', name: 'context.json', mimeType: 'application/json', bytes: fs.readFileSync(contextFile) }), notes);
    if (entries.length) file('agent', 'claude.json', 'application/json', path.join(dir, 'claude.json'));
    // A trace holds raw cookies and typed passwords, so one from a signed-in app never leaves this machine.
    const signedIn = Boolean(config.profile) || secrets.length > client.secrets.length;
    if (!signedIn) file('trace', 'trace.zip', 'application/zip', trace);
    enqueue('result', () =>
      client.request('PATCH', client.recording(session, id), {
        status, durationMs, expected, actual,
      })
    );
    enqueue('finding', async () => {
      const finding = await addFinding(client, session, id, { status, expected, actual, dir, bugs: recorder.bugs });
      await client.request('PATCH', client.recording(session, id), { finding });
    });
    await queue;
    return {
      ...local,
      uploaded: problems.length === 0,
      ...(problems.length ? { problems } : {}),
      ...(notes.length ? { notUploaded: notes } : {}),
      ...(signedIn ? { trace: 'Kept on this machine: it holds sign-in data' } : {}),
    };
  }

  // A recording nobody finishes must not lose its evidence or keep a browser open for ever.
  const idleMs = (config.idle ?? IDLE_MINUTES) * 60_000;
  let busy = 0;
  let idle;
  const stop = async (why) => {
    clearTimeout(idle);
    await handlers.finish({ status: 'blocked', expected: '', actual: why }).catch(() => {});
    fs.rmSync(config.state, { force: true });
    process.exit(0);
  };
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => (busy ? touch() : void stop(`The recording was left open and closed itself after ${idleMs / 60_000} min without a command`)), idleMs);
  };
  touch();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => void stop('The recorder was stopped before the recording was finished'));

  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', async () => {
      const { command, ...input } = JSON.parse(raw);
      let reply;
      busy += 1;
      touch();
      try {
        reply = await handlers[command](input);
      } catch (error) {
        reply = { error: redact(error.message, secrets) };
      }
      busy -= 1;
      touch();
      response.end(JSON.stringify(reply));
      if (command === 'finish') {
        fs.rmSync(config.state, { force: true });
        setTimeout(() => process.exit(0), 100);
      }
    });
  });
  server.requestTimeout = 0;
  await new Promise((resolve) => server.listen(config.socket, resolve));
  fs.writeFileSync(config.state, JSON.stringify({ pid: process.pid, socket: config.socket }));
}

const html = (text) => String(text).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]).replace(/\n/g, '<br>');

async function addFinding(client, session, id, { status, expected, actual, dir, bugs = [] }) {
  const recording = await client.request('GET', client.recording(session, id));
  const signals = recording.steps.flatMap((s) => s.signals);
  const comment = [
    `<p><strong>${html(recording.title)}</strong></p>`,
    `<ol>${recording.steps.map((s) => `<li>${html(s.title)}</li>`).join('')}</ol>`,
    expected && `<p><strong>Expected:</strong> ${html(expected)}</p>`,
    actual && `<p><strong>Actual:</strong> ${html(actual)}</p>`,
    bugs.length > 0 && `<p><strong>Bugs marked:</strong></p><ul>${bugs.map((b) => `<li>${html(`${b.title} (step ${b.step}${b.severity ? `, ${b.severity}` : ''}). Expected: ${b.expected} Actual: ${b.actual}`)}</li>`).join('')}</ul>`,
    signals.length > 0 && `<p><strong>Also seen:</strong> ${html(signals.slice(0, 5).join('; '))}</p>`,
  ].filter(Boolean).join('');
  const finding = await client.request('POST', `/sessions/${session}/findings`, {
    status, comment: comment.slice(0, 10_000), elapsed: Math.round(recording.durationMs / 1000),
  });
  const last = path.join(dir, `step-${recording.steps.length}.png`);
  if (fs.existsSync(last)) {
    await client.attach(`/sessions/${session}/findings/${finding._id}`, { name: 'last-step.png', mimeType: 'image/png', bytes: fs.readFileSync(last) });
  }
  return finding._id;
}

// ------------------------------------------------------------- commands

function call(cwd, id, message) {
  const state = workDir(cwd, 'recordings', `${id}.json`);
  if (!fs.existsSync(state)) throw new UsageError(`No open recording ${id} in this folder`);
  const { socket } = JSON.parse(fs.readFileSync(state, 'utf8'));
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: socket, method: 'POST', path: '/' }, (response) => {
      let raw = '';
      response.on('data', (chunk) => (raw += chunk));
      response.on('end', () => (raw ? resolve(JSON.parse(raw)) : reject(new UsageError('The recorder stopped'))));
    });
    request.on('error', () => {
      fs.rmSync(state, { force: true });
      reject(new UsageError(`Recording ${id} is no longer running. Start a new one.`));
    });
    request.end(JSON.stringify(message));
  });
}

const required = (options, ...names) => {
  for (const name of names) if (!options[name]) throw new UsageError(`Missing --${name}\n${HELP}`);
};

function requireClient() {
  const client = connect();
  if (!client) throw new UsageError('Set TESTDINO_PAT and TESTDINO_PROJECT_ID first');
  return client;
}

async function start({ cwd, options }) {
  required(options, 'title', 'url');
  const idle = options.idle === undefined ? IDLE_MINUTES : Number(options.idle);
  if (!(idle >= 1 && idle <= 180)) throw new UsageError('--idle is in minutes, from 1 to 180');
  loadPlaywright(cwd);
  if (options.profile) requireProfile(options.profile);
  const client = connect();
  let id = `local-${Date.now()}`;
  let session = options.session ?? null;
  if (client) {
    required(options, 'session');
    const recording = await client.request('POST', `/sessions/${options.session}/recordings`, {
      title: options.title,
      startUrl: redact(options.url),
      browser: options.profile ? `Chrome, signed in as ${options.profile}` : 'Chromium, clean browser',
      ...(options.flow ? { flow: options.flow } : {}),
      ...(options.previous ? { previous: options.previous } : {}),
    });
    id = recording._id;
    session = recording.session;
  }
  const [width, height] = (options.size ?? '').split('x').map(Number);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-')); // private to this user
  const state = workDir(cwd, 'recordings', `${id}.json`);
  const config = path.join(temp, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    cwd, id, session, state, url: options.url, title: options.title, flow: options.flow, idle, profile: options.profile, headed: options.headed || Boolean(options.profile),
    size: width && height ? { width, height } : undefined, socket: path.join(temp, 's'),
  }));
  const logFile = path.join(temp, 'log');
  const log = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '__serve', config], { cwd, detached: true, stdio: ['ignore', log, log] });
  let exited = false;
  child.on('exit', () => (exited = true));
  for (let i = 0; i < 300 && !fs.existsSync(state) && !exited; i++) await sleep(100);
  if (!fs.existsSync(state)) {
    if (client) await client.request('PATCH', client.recording(session, id), { status: 'blocked', actual: 'The browser did not start' });
    throw new UsageError(`The browser did not start: ${fs.readFileSync(logFile, 'utf8').slice(-1500)}`);
  }
  child.unref();
  const first = await call(cwd, id, { command: 'step', title: `Open ${redact(options.url)}`, code: `await page.goto(${JSON.stringify(options.url)});` });
  // TESTDINO_APP_URL is the project page: https://app.testdino.com/<org>/projects/<project>
  const watch = client && process.env.TESTDINO_APP_URL ? { watch: `${process.env.TESTDINO_APP_URL}/sessions/${session}/recordings/${id}` } : {};
  return { recording: id, uploading: Boolean(client), ...watch, ...first };
}

const commands = {
  start,

  /** A normal Chrome window with its own profile. The person signs in, so no password passes through the agent. */
  async login({ options }) {
    required(options, 'profile', 'url');
    const chrome = {
      darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      linux: '/usr/bin/google-chrome',
      win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    }[process.platform];
    if (!chrome || !fs.existsSync(chrome)) throw new UsageError('Google Chrome is needed for a saved sign-in');
    const dir = profileDir(options.profile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.stderr.write('Sign in, then quit that Chrome window (Cmd+Q on a Mac). Waiting...\n');
    // Playwright opens the profile with the same two flags, so it can read the cookies.
    const child = spawn(chrome, [`--user-data-dir=${dir}`, '--use-mock-keychain', '--password-store=basic', '--no-first-run', '--no-default-browser-check', options.url], { stdio: 'ignore' });
    await new Promise((resolve) => child.on('close', resolve));
    return { profile: options.profile, saved: dir };
  },

  async step({ cwd, args }) {
    const [id, title] = args;
    if (!id || !title) throw new UsageError(HELP);
    const code = fs.readFileSync(0, 'utf8');
    if (!code.trim()) throw new UsageError('Give the Playwright code on standard input');
    return call(cwd, id, { command: 'step', title, code });
  },

  /** One recording can hold several bugs. Each is pinned to its step, with the screen and the app state at that moment. */
  async 'mark-bug'({ cwd, args, options }) {
    const [id, title] = args;
    if (!id || !title) throw new UsageError(HELP);
    required(options, 'expected', 'actual');
    if (options.severity && !SEVERITIES.includes(options.severity)) throw new UsageError(`--severity must be one of: ${SEVERITIES.join(', ')}`);
    return call(cwd, id, { command: 'bug', title, expected: options.expected, actual: options.actual, severity: options.severity });
  },

  /** Takes back a bug pinned by mistake, while its recording is still open. */
  async 'unpin-bug'({ cwd, args }) {
    const [id, n] = args;
    if (!id || !/^\d+$/.test(n ?? '')) throw new UsageError(HELP);
    return call(cwd, id, { command: 'unbug', n: Number(n) });
  },

  /** The recordings still running in this folder. An agent that was restarted picks its work up from here. */
  async open({ cwd }) {
    const folder = workDir(cwd, 'recordings');
    const open = [];
    for (const name of fs.readdirSync(folder)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const status = await call(cwd, name.slice(0, -5), { command: 'status' }).catch(() => null); // a dead one removes its own file
      if (status) open.push(status);
    }
    return { open: open.length, recordings: open };
  },

  /** A finished recording as one small bundle: steps, actions, bugs, failed calls, errors, state, build and Sentry links. */
  async context({ cwd, args }) {
    if (!args[0]) throw new UsageError(HELP);
    if (!/^[\w-]+$/.test(args[0])) throw new UsageError('That is not a recording id');
    if (fs.existsSync(workDir(cwd, 'recordings', `${args[0]}.json`))) throw new UsageError(`Recording ${args[0]} is still open. Finish it first.`);
    const bundle = bugContext(workDir(cwd, 'recordings', args[0]));
    if (!bundle) throw new UsageError(`No finished recording ${args[0]} in this folder. Its evidence is kept on the machine that recorded it.`);
    return bundle;
  },

  async finish({ cwd, args, options }) {
    if (!['passed', 'failed', 'blocked'].includes(options.status)) throw new UsageError('--status must be passed, failed or blocked');
    required(options, 'expected', 'actual');
    return call(cwd, args[0], { command: 'finish', status: options.status, expected: options.expected, actual: options.actual, agentSession: process.env.CLAUDE_CODE_SESSION_ID });
  },

  /** The same steps again in a fresh browser, linked to the earlier recording. Leaves it open to judge. */
  async rerun({ cwd, args, options }) {
    required(options, 'session');
    const client = requireClient();
    const old = await client.request('GET', client.recording(options.session, args[0]));
    const [, ...steps] = old.steps;
    let result = await start({ cwd, options: { ...options, title: old.title, flow: old.flow || undefined, url: options.url ?? old.startUrl, previous: old._id } });
    const { recording } = result;
    const replayed = [{ step: 1, ok: result.ok, signals: result.signals }];
    for (const step of steps) {
      result = await call(cwd, recording, { command: 'step', title: step.title, code: step.code });
      replayed.push({ step: result.step, title: step.title, ok: result.ok, signals: result.signals, ...(result.error ? { error: result.error } : {}) });
      if (!result.ok) break;
    }
    return { recording, before: { status: old.status, expected: old.expected, actual: old.actual }, steps: replayed, last: result };
  },

  async feedback({ cwd, options }) {
    required(options, 'session');
    const client = requireClient();
    const out = [];
    const folder = workDir(cwd, 'feedback');
    for (const row of await client.request('GET', `/sessions/${options.session}/recordings`)) {
      if (!row.openComments) continue;
      const recording = await client.request('GET', client.recording(options.session, row._id));
      for (const comment of recording.comments.filter((c) => c.status === 'open')) {
        const step = recording.steps.find((s) => s.n === comment.step);
        fs.mkdirSync(folder, { recursive: true });
        const image = path.join(folder, `${comment._id}.png`);
        if (step?.screenshot) await pin(cwd, step.screenshot, comment, image);
        out.push({
          comment: comment._id, recording: recording._id, scenario: recording.title, text: comment.text,
          element: comment.element || null, at: { step: comment.step, title: step?.title, page: step?.url, x: `${comment.x.toFixed(1)}%`, y: `${comment.y.toFixed(1)}%` },
          image: step?.screenshot ? image : null,
        });
      }
    }
    return { open: out.length, comments: out };
  },

  async address({ args, options }) {
    required(options, 'session', 'by', 'reply');
    const client = requireClient();
    await client.request('PATCH', `${client.recording(options.session, args[0])}/comments/${args[1]}`, { status: 'addressed', addressedBy: options.by, reply: redact(options.reply, client.secrets) });
    return { comment: args[1], status: 'addressed', next: 'A person checks it in TestDino and resolves it' };
  },

  /** The whole agent log since the session's first recording, attached to the session. */
  async log({ options }) {
    required(options, 'session');
    const client = requireClient();
    const recordings = await client.request('GET', `/sessions/${options.session}/recordings`);
    if (!recordings.length) throw new UsageError('This session has no recordings');
    const entries = agentLog({ from: Date.parse(recordings[0].createdAt) - 600_000, secrets: client.secrets });
    if (!entries.length) throw new UsageError('No Claude Code transcript was found for this conversation');
    const { session } = await client.request('GET', client.recording(options.session, recordings[0]._id));
    await client.attach(`/sessions/${session}`, { name: 'claude-session-log.json', mimeType: 'application/json', bytes: Buffer.from(JSON.stringify(entries, null, 2)) });
    return { attached: 'claude-session-log.json', entries: entries.length };
  },
};

/** The screenshot with a ring where the reviewer clicked. */
async function pin(cwd, url, { x, y }, file) {
  const { chromium } = loadPlaywright(cwd);
  const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<body style="margin:0"><div id="shot" style="position:relative;display:inline-block"><img style="display:block" src="data:image/png;base64,${bytes.toString('base64')}"><i style="position:absolute;left:${Number(x)}%;top:${Number(y)}%;width:36px;height:36px;margin:-21px;border:3px solid #f0f;border-radius:50%"></i></div>`);
    await page.locator('img').evaluate((img) => img.decode());
    await page.locator('#shot').screenshot({ path: file });
  } finally {
    await browser.close();
  }
}

const VALUES = new Set(['session', 'title', 'url', 'flow', 'profile', 'previous', 'size', 'status', 'expected', 'actual', 'by', 'reply', 'severity', 'idle']);

function parse(argv) {
  const args = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) args.push(argv[i]);
    else if (argv[i] === '--headed') options.headed = true;
    else {
      const name = argv[i].slice(2);
      if (!VALUES.has(name)) throw new UsageError(`Unknown option --${name}`);
      options[name] = argv[++i];
      if (!options[name]) throw new UsageError(`--${name} needs a value`);
    }
  }
  return { args, options };
}

const [command, ...rest] = process.argv.slice(2);
if (command === '__serve') await serve(rest[0]);
else {
  try {
    if (!Object.hasOwn(commands, command ?? '')) throw new UsageError(HELP);
    const result = await commands[command]({ cwd: process.cwd(), ...parse(rest) });
    console.log(JSON.stringify(result, null, 2));
    if (result.error) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ error: redact(error.message, connect()?.secrets) }, null, 2));
    process.exitCode = 2;
  }
}
