// TestDino client and redaction shared by record.mjs and bugbash.mjs. No dependencies, Node 18+.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

export class UsageError extends Error {}

const DEFAULT_API = 'https://tcm.testdino.com/api/v1';

// ------------------------------------------------------------ redaction

const SECRET_KEY = '(?:[\\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)[\\w-]*|otp|pin|cvv|cvc|card[_-]?number)';
const RULES = [
  [new RegExp(`("${SECRET_KEY}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|[\\d.]+)`, 'gi'), '$1"[redacted]"'],
  // The same JSON, escaped inside another JSON string.
  [new RegExp(`(\\\\"${SECRET_KEY}\\\\"\\s*:\\s*)\\\\"[^"\\\\]*\\\\"`, 'gi'), '$1\\"[redacted]\\"'],
  [new RegExp(`([?&;\\s]|^)(${SECRET_KEY}|code|sig|signature|access|auth|session)=([^&\\s"'\\\\]+)`, 'gi'), '$1$2=[redacted]'],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 [redacted]'],
  [/\beyJ[\w-]{6,}\.[\w-]+\.[\w-]*/g, '[redacted token]'],
  [/\b(?:td_(?:pat|api)_|sk-|sk_live_|gh[pousr]_|xox[abprs]-|AKIA)[\w-]{8,}/g, '[redacted key]'],
  [/(\bpassword\b\s*(?:is|:)\s*)\S+/gi, '$1[redacted]'],
  // "log in with me@site.com pa55word": a mixed word right after an email address.
  [/([\w.+-]+@[\w-]+\.[\w.-]+[\s:,/|]+)(?=\S*\d)(?=\S*[a-z])\S{8,}/gi, '$1[redacted]'],
];

/** Removes known secret values first, then anything that looks like one. */
export function redact(value, secrets = []) {
  let text = String(value ?? '');
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    for (const form of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) {
      text = text.split(form).join('[redacted]');
    }
  }
  for (const [pattern, replacement] of RULES) text = text.replace(pattern, replacement);
  return text;
}

// --------------------------------------------------------------- client

/** null when the environment has no token: evidence then stays on this machine. */
export function connect(env = process.env) {
  const token = env.TESTDINO_PAT;
  const project = env.TESTDINO_PROJECT_ID;
  if (!token || !project) return null;
  const root = `${(env.TESTDINO_TCM_URL ?? DEFAULT_API).replace(/\/$/, '')}/projects/${project}`;

  async function request(method, route, body) {
    const response = await fetch(`${root}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = payload.message ?? payload.error?.message ?? payload.error ?? response.statusText;
      throw new Error(`TestDino ${response.status} on ${method} ${route}: ${typeof message === 'string' ? message : JSON.stringify(message)}`);
    }
    return payload.data;
  }

  async function put(sasUrl, bytes, mimeType) {
    const response = await fetch(sasUrl, {
      method: 'PUT',
      headers: { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': mimeType },
      body: bytes,
      signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok) throw new Error(`Upload failed with ${response.status}`);
  }

  const recording = (session, id) => `/sessions/${session}/recordings/${id}`;
  return {
    secrets: [token],
    request,
    recording,
    async upload(session, id, bytes, mimeType) {
      const { sasUrl, blobUrl } = await request('POST', `${recording(session, id)}/upload-url`, { mimeType, fileSize: bytes.length });
      await put(sasUrl, bytes, mimeType);
      return blobUrl;
    },
    async addFile(session, id, { kind, name, mimeType, bytes }) {
      const blobUrl = await this.upload(session, id, bytes, mimeType);
      await request('POST', `${recording(session, id)}/files`, { kind, name, mimeType, blobUrl });
    },
    /** An ordinary attachment on the session or on one finding. */
    async attach(owner, { name, mimeType, bytes }) {
      const token = await request('POST', `${owner}/attachments/upload-token`, { mimeType, fileSize: bytes.length, fileName: name });
      await put(token.sasUrl, bytes, mimeType);
      await request('POST', `${owner}/attachments`, {
        fileName: token.blobName.split('/').at(-1),
        originalFileName: name,
        fileSize: bytes.length,
        mimeType,
        blobUrl: token.blobUrl,
        containerName: token.containerName,
      });
    },
  };
}

// ----------------------------------------------------------- playwright

export function loadPlaywright(cwd) {
  // The project's own Playwright first, so the recorder uses the browsers the project already has.
  // Then the one installed next to the recorder, as in the Claude Desktop bundle.
  for (const from of [path.join(cwd, 'package.json'), import.meta.url]) {
    try {
      return createRequire(from)('@playwright/test');
    } catch {
      // Try the next place.
    }
  }
  throw new UsageError('@playwright/test is not installed here. Run this from the folder that has it, or run: npm i -D @playwright/test');
}

export const profileDir = (name) => {
  if (!/^[\w-]+$/.test(name)) throw new UsageError('A profile name can hold letters, digits, - and _');
  return path.join(os.homedir(), '.testdino', 'profiles', name);
};

export function requireProfile(name) {
  const dir = profileDir(name);
  if (!fs.existsSync(dir)) throw new UsageError(`No saved sign-in called "${name}". Run: record.mjs login --profile ${name} --url <app url>`);
  return dir;
}

/** The saved sign-in as a Playwright storageState file. The caller deletes it. */
export async function exportState(cwd, name, file) {
  const { chromium } = loadPlaywright(cwd);
  const context = await chromium.launchPersistentContext(requireProfile(name), { channel: 'chrome', headless: true });
  try {
    fs.writeFileSync(file, '', { mode: 0o600 });
    await context.storageState({ path: file });
  } finally {
    await context.close();
  }
}

// ------------------------------------------------------ the agent's log

/** What Claude said and did between two times, from its own transcript. */
export function agentLog({ from = 0, to = Date.now(), secrets = [], sessionId = process.env.CLAUDE_CODE_SESSION_ID } = {}) {
  if (!sessionId) return [];
  const root = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects');
  if (!fs.existsSync(root)) return [];
  const file = fs.readdirSync(root).map((dir) => path.join(root, dir, `${sessionId}.jsonl`)).find((f) => fs.existsSync(f));
  if (!file) return [];
  const clip = (value, size) => {
    const text = redact(typeof value === 'string' ? value : JSON.stringify(value), secrets);
    return text.length > size ? `${text.slice(0, size)}\n… ${text.length - size} more characters` : text;
  };
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Date.parse(row.timestamp ?? '');
    if (!['user', 'assistant'].includes(row.type) || row.isMeta || !(at >= from && at <= to)) continue;
    const content = row.message?.content;
    for (const block of typeof content === 'string' ? [{ type: 'text', text: content }] : (content ?? [])) {
      if (block.type === 'text' && block.text.trim()) {
        entries.push({ at, who: row.type === 'user' ? 'user' : 'claude', text: clip(block.text, 4000) });
      } else if (block.type === 'tool_use') {
        entries.push({ at, who: 'tool', tool: block.name, text: clip(block.input?.command ?? block.input, 2000) });
      } else if (block.type === 'tool_result') {
        const body = Array.isArray(block.content) ? block.content.map((c) => c.text ?? `[${c.type}]`).join('\n') : block.content;
        entries.push({ at, who: 'result', error: block.is_error === true, text: clip(body ?? '', 2000) });
      }
    }
  }
  return entries;
}
