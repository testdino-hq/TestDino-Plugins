#!/usr/bin/env node
// Proof and baseline rules for /testdino:bugbash. No dependencies, Node 18+.
// Prints one JSON object on stdout; progress goes to stderr.
// Run it from the folder that holds playwright.config.*

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect, exportState, UsageError } from '../../../packages/recorder/src/testdino.mjs';

export const LEDGER = path.join('.testdino', 'bugbash.json');
const AUTONOMY = ['report', 'log', 'fix'];
const STATUSES = ['open', 'fixed'];
const DEFAULT_SETTINGS = { autonomy: 'log', provider: null, target: {}, maxTickets: 5, baseUrl: null, storageState: null, never: [] };

// ---------------------------------------------------------------- ledger

export function readLedger(cwd) {
  const file = path.join(cwd, LEDGER);
  if (!fs.existsSync(file)) return { version: 1, settings: { ...DEFAULT_SETTINGS }, findings: [] };
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UsageError(`${LEDGER} is not valid JSON (${error.message}). Fix it by hand; it holds the team's baseline.`);
  }
  const settings = { ...DEFAULT_SETTINGS, ...data.settings };
  if (!AUTONOMY.includes(settings.autonomy)) {
    throw new UsageError(`settings.autonomy in ${LEDGER} must be one of: ${AUTONOMY.join(', ')}`);
  }
  return { version: 1, settings, findings: data.findings ?? [] };
}

function writeLedger(cwd, ledger) {
  const file = path.join(cwd, LEDGER);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`);
  fs.renameSync(temp, file);
}

function nextId(findings) {
  return `BB-${Math.max(0, ...findings.map((f) => Number(f.id.slice(3)) || 0)) + 1}`;
}

// ------------------------------------------------------- reading a result

const plain = (text) => String(text ?? '').replace(/\u001b\[[0-9;]*m/g, '');

function bugStepError(steps = []) {
  for (const step of steps) {
    if (/^BUG:/.test(step.title) && step.error) return { step: step.title, message: plain(step.error.message) };
    const nested = bugStepError(step.steps);
    if (nested) return nested;
  }
  return null;
}

function collectTests(report, specFile) {
  const root = report.config?.rootDir ?? '';
  const found = [];
  const visit = (suite) => {
    for (const spec of suite.specs ?? []) {
      // Setup projects run too; only this spec file is evidence.
      if (path.resolve(root, spec.file) !== specFile) continue;
      for (const test of spec.tests) found.push({ title: spec.title, project: test.projectName, result: test.results.at(-1) });
    }
    (suite.suites ?? []).forEach(visit);
  };
  (report.suites ?? []).forEach(visit);
  return found;
}

// passed: the expected behaviour holds. failed: the BUG step's own assertion
// failed. Anything else (login, navigation, locator timeout) proves nothing.
export function readOutcome(report, specFile) {
  const tests = collectTests(report, specFile);
  if (tests.length === 0) {
    const reason = plain(report.errors?.[0]?.message) || 'No test ran from this file. Check the path, --project and testMatch.';
    return { state: 'inconclusive', reason };
  }
  const rows = tests.map(({ title, project, result }) => {
    if (result?.status === 'passed') return { title, project, state: 'passed' };
    const bug = bugStepError(result?.steps);
    const message = plain(result?.error?.message ?? result?.errors?.[0]?.message) || `status: ${result?.status ?? 'did not run'}`;
    if (!bug) return { title, project, state: 'inconclusive', reason: `Stopped outside the "BUG:" step: ${message}` };
    if (!bug.message.includes('expect(')) {
      return { title, project, state: 'inconclusive', reason: `The "BUG:" step failed on an action, not an expect(): ${bug.message}` };
    }
    return { title, project, state: 'failed', step: bug.step, message: bug.message };
  });
  const states = new Set(rows.map((row) => row.state));
  if (states.size > 1) {
    return { state: 'inconclusive', reason: 'Projects or tests disagree. Use one test per file and pass --project.', rows };
  }
  const first = rows[0];
  return {
    state: first.state,
    ...(first.reason ? { reason: first.reason } : {}),
    ...(first.state === 'failed' ? { step: first.step, message: first.message, signature: signature(first) } : {}),
    video: tests[0].result?.attachments?.find((a) => a.name === 'video')?.path ?? null,
    rows,
  };
}

// The step plus the assertion line, without values that change between runs.
function signature({ step, message }) {
  const assertion = message.split('\n').find((line) => line.includes('expect(')) ?? '';
  return `${step} | ${assertion.replace(/\d+/g, 'N').trim()}`;
}

// ---------------------------------------------------------- running tests

function findUp(cwd, relative) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', relative);
    if (fs.existsSync(candidate)) return candidate;
    if (dir === path.dirname(dir)) return null;
  }
}

function runOnce({ cwd, spec, options, storageState }) {
  const playwright = findUp(cwd, path.join('@playwright', 'test', 'cli.js'));
  if (!playwright) throw new UsageError('@playwright/test is not installed here. Run this from the folder with playwright.config.*');
  const tdpw = findUp(cwd, path.join('@testdino', 'playwright', 'bin', 'tdpw.js'));
  const recorded = Boolean(tdpw && process.env.TESTDINO_TOKEN && !options['no-stream']);

  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bugbash-'));
  const reportFile = path.join(out, 'report.json');
  // Playwright reads a file argument as a regular expression.
  const filter = spec.split(path.sep).join('/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const playwrightArgs = [filter, '--reporter=json', '--retries=0', '--workers=1', `--output=${path.join(out, 'results')}`];
  if (options.project) playwrightArgs.push(`--project=${options.project}`);
  if (options.config) playwrightArgs.push(`--config=${options.config}`);
  const args = recorded
    ? [tdpw, 'test', '--tags', ['bugbash', options.tags].filter(Boolean).join(','), '--', ...playwrightArgs]
    : [playwright, 'test', ...playwrightArgs];

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...(storageState ? { BUGBASH_STORAGE_STATE: storageState } : {}), PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile, PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        log += chunk;
        process.stderr.write(chunk);
      });
    }
    child.on('error', reject);
    child.on('close', () => {
      // The exit code is not used: TestDino quarantine can turn a failure into exit 0.
      let outcome;
      try {
        outcome = readOutcome(JSON.parse(fs.readFileSync(reportFile, 'utf8')), path.resolve(cwd, spec));
      } catch {
        outcome = { state: 'inconclusive', reason: `Playwright wrote no report. Last output:\n${plain(log).slice(-1500)}` };
      }
      // The folder goes; the recording keeps its copy.
      const proof = options.recording && outcome.video && fs.existsSync(outcome.video) ? fs.readFileSync(outcome.video) : null;
      fs.rmSync(out, { recursive: true, force: true });
      const runUrl = plain(log).match(/View run\s+(https?:\/\/\S+)/)?.[1] ?? null;
      resolve({ ...outcome, proof, recorded: recorded && runUrl !== null, runUrl });
    });
  });
}

// Two separate processes, so nothing carries over in the browser.
async function runTwice({ profile, ...context }, stopOn) {
  const temp = profile ? fs.mkdtempSync(path.join(os.tmpdir(), 'bugbash-state-')) : null;
  try {
    if (temp) {
      context.storageState = path.join(temp, 'state.json');
      await exportState(context.cwd, profile, context.storageState);
    }
    const first = await runOnce(context);
    if (first.state === 'inconclusive' || first.state === stopOn) return [first];
    return [first, await runOnce(context)];
  } finally {
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Adds the proof videos and the verdict to the TestDino recording of the scenario. */
async function uploadProof({ session, recording }, runs, text) {
  if (!recording) return {};
  const client = connect();
  if (!client) return { proofUploaded: false, proofReason: 'TESTDINO_PAT and TESTDINO_PROJECT_ID are not set' };
  if (!session) throw new UsageError('--recording needs --session');
  try {
    for (const [index, run] of runs.entries()) {
      if (!run.proof) continue;
      const name = `${text.startsWith('Failed') ? 'bug' : 'fix'}-run-${index + 1}.webm`;
      await client.addFile(session, recording, { kind: 'proof', name, mimeType: 'video/webm', bytes: run.proof });
    }
    await client.request('PATCH', client.recording(session, recording), { proof: text });
    return { proofUploaded: true };
  } catch (error) {
    return { proofUploaded: false, proofReason: error.message };
  }
}

export function judge(runs) {
  const bad = runs.find((run) => run.state === 'inconclusive');
  if (bad) return { verdict: 'inconclusive', reason: bad.reason };
  if (runs.every((run) => run.state === 'passed')) return { verdict: 'passes' };
  if (runs.some((run) => run.state === 'passed')) {
    return { verdict: 'unstable', reason: 'It failed once and passed once. Not proof of a bug.' };
  }
  if (runs.length > 1 && runs[0].signature !== runs[1].signature) return { verdict: 'unstable', reason: 'The 2 runs failed differently.' };
  return { verdict: 'fails', step: runs[0].step, message: runs[0].message };
}

const evidence = (runs) => ({
  recorded: runs.every((run) => run.recorded),
  runUrls: runs.map((run) => run.runUrl).filter(Boolean),
});

// --------------------------------------------------------------- labels

export function label(finding, verdict, closedTickets = []) {
  if (verdict === 'passes') return finding.status === 'open' ? 'fixed' : 'holding';
  if (verdict !== 'fails') return 'inconclusive';
  const closed = finding.status === 'fixed' || closedTickets.includes(finding.ticket?.key);
  return closed ? 'regression' : 'known';
}

// ------------------------------------------------------------- commands

function specPath(cwd, value) {
  if (!value) throw new UsageError('Give the spec file.');
  const relative = path.relative(cwd, path.resolve(cwd, value));
  if (!fs.existsSync(path.join(cwd, relative))) throw new UsageError(`No such file: ${value}`);
  return relative;
}

const commands = {
  async init({ cwd }) {
    const ledger = readLedger(cwd);
    if (!fs.existsSync(path.join(cwd, LEDGER))) writeLedger(cwd, ledger);
    return { ledger: LEDGER, ...ledger };
  },

  async list({ cwd }) {
    return { ledger: LEDGER, exists: fs.existsSync(path.join(cwd, LEDGER)), ...readLedger(cwd) };
  },

  // The only way a finding enters the ledger.
  async confirm({ cwd, args, options }) {
    const spec = specPath(cwd, args[0]);
    if (!options.title) throw new UsageError('confirm needs --title "what is broken"');
    const before = readLedger(cwd);
    const known = before.findings.find((finding) => finding.spec === spec);
    if (known) throw new UsageError(`${spec} is already ${known.id}. Use replay for it.`);
    const runs = await runTwice({ cwd, spec, options, profile: options.profile }, 'passed');
    const result = judge(runs);
    if (result.verdict !== 'fails') return { confirmed: false, ...result, ...evidence(runs) };
    const ledger = readLedger(cwd);
    const finding = {
      id: nextId(ledger.findings),
      title: options.title,
      flow: options.flow ?? null,
      spec,
      project: options.project ?? null,
      status: 'open',
      step: result.step,
      ticket: null,
      session: options.session ?? null,
      recording: options.recording ?? null,
      profile: options.profile ?? null,
      pr: null,
      runUrls: evidence(runs).runUrls,
      firstSeen: new Date().toISOString(),
    };
    ledger.findings.push(finding);
    writeLedger(cwd, ledger);
    return { confirmed: true, finding, message: result.message, ...evidence(runs), ...(await uploadProof(options, runs, 'Failed 2 of 2 in a clean browser')) };
  },

  // After a fix: the same test has to pass twice.
  async check({ cwd, args, options }) {
    const finding = readLedger(cwd).findings.find((item) => item.id === args[0]);
    if (!finding) throw new UsageError(`No finding ${args[0]} in ${LEDGER}`);
    const spec = specPath(cwd, finding.spec);
    const runs = await runTwice({ cwd, spec, options: { project: finding.project, ...options }, profile: finding.profile }, 'failed');
    const result = judge(runs);
    const fixed = result.verdict === 'passes';
    return { id: finding.id, fixed, ...result, ...evidence(runs), ...(fixed ? await uploadProof(options, runs, 'Passed 2 of 2 in a clean browser') : {}) };
  },

  async replay({ cwd, options }) {
    const closed = (options.closed ?? '').split(',').filter(Boolean);
    const results = [];
    for (const finding of readLedger(cwd).findings) {
      const row = { id: finding.id, title: finding.title, ticket: finding.ticket };
      if (!fs.existsSync(path.join(cwd, finding.spec))) {
        results.push({ ...row, label: 'inconclusive', reason: `${finding.spec} is not in this checkout` });
        continue;
      }
      // An open bug needs 2 passes to count as fixed, a fixed one 2 failures to count as back.
      const stopOn = finding.status === 'fixed' ? 'passed' : undefined;
      const runs = await runTwice({ cwd, spec: finding.spec, options: { project: finding.project, ...options }, profile: finding.profile }, stopOn);
      const { verdict, reason } = judge(runs);
      results.push({ ...row, label: label(finding, verdict, closed), ...(reason ? { reason } : {}), ...evidence(runs) });
    }
    return { results };
  },

  async update({ cwd, args, options }) {
    const ledger = readLedger(cwd);
    const finding = ledger.findings.find((item) => item.id === args[0]);
    if (!finding) throw new UsageError(`No finding ${args[0]} in ${LEDGER}`);
    if (options.status && !STATUSES.includes(options.status)) throw new UsageError(`--status must be ${STATUSES.join(' or ')}`);
    if (options.status) finding.status = options.status;
    if (options.ticket) finding.ticket = { provider: options.provider ?? ledger.settings.provider, key: options.ticket, url: options.url ?? null };
    if (options.pr) finding.pr = options.pr;
    writeLedger(cwd, ledger);
    return { finding };
  },
};

const VALUE_OPTIONS = new Set(['recording', 'profile', 'title', 'flow', 'project', 'config', 'tags', 'session', 'closed', 'status', 'ticket', 'provider', 'url', 'pr']);

export function parseArgs(argv) {
  const args = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) {
      args.push(argv[i]);
      continue;
    }
    const [name, ...inline] = argv[i].slice(2).split('=');
    if (name === 'no-stream') options[name] = true;
    else if (!VALUE_OPTIONS.has(name)) throw new UsageError(`Unknown option --${name}`);
    else {
      const value = inline.length ? inline.join('=') : argv[++i];
      if (value === undefined || value === '') throw new UsageError(`--${name} needs a value`);
      options[name] = value;
    }
  }
  return { args, options };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(commands, command ?? '')) throw new UsageError(`Commands: ${Object.keys(commands).join(', ')}`);
    const result = await commands[command]({ cwd: process.cwd(), ...parseArgs(rest) });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.log(JSON.stringify({ error: error.message }, null, 2));
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
