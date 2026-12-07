import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AiBadOutputError,
  AiRunner,
  AiTimeoutError,
  AiUnavailableError,
  buildChildEnv,
  checkAi,
  quoteForCmd,
  removeDirBestEffort,
  unwrapClaudeEnvelope,
} from '../../../src/server/ai/runner.js';
import { extractFirstJsonObject } from '../../../src/server/ai/json.js';

const fake = path.resolve('tests/fixtures/fake-ai.mjs');
const schema = z.object({ classificazione: z.string(), motivo: z.string() });

let dir: string;
let state: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'runner-test-'));
  state = path.join(dir, 'state.log');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const runner = (mode: string) =>
  new AiRunner('claude', { command: { file: process.execPath, args: [fake, mode, state] } });
const calls = () => readFileSync(state, 'utf8').trim().split('\n');

describe('AiRunner', () => {
  it('returns a typed object for valid JSON', async () => {
    const out = await runner('valid').run('hello', schema, { timeoutMs: 20_000 });
    expect(out).toEqual({ classificazione: 'interessato', motivo: 'ok' });
  });

  it('retries once on invalid output and then succeeds with 2 calls', async () => {
    const out = await runner('invalid-then-valid').run('hello', schema, { timeoutMs: 20_000 });
    expect(out.classificazione).toBe('interessato');
    expect(calls()).toHaveLength(2);
  });

  it('throws AiBadOutputError when output never validates', async () => {
    await expect(runner('no-json').run('hello', schema, { timeoutMs: 20_000 })).rejects.toBeInstanceOf(AiBadOutputError);
    expect(calls()).toHaveLength(2);
  });

  it('times out on a process that never ends', async () => {
    const started = Date.now();
    await expect(runner('hang').run('hello', schema, { timeoutMs: 1000 })).rejects.toBeInstanceOf(AiTimeoutError);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(calls()).toHaveLength(1); // timeouts are not retried
    expect(existsSync(calls()[0].split('\t')[0])).toBe(false);
  });

  it('throws AiUnavailableError for a missing command', async () => {
    const r = new AiRunner('claude', { command: { file: 'definitely-not-a-real-cli-xyz', args: [] } });
    await expect(r.run('hello', schema)).rejects.toBeInstanceOf(AiUnavailableError);
  });

  it('runs in an empty temp dir that is removed afterwards', async () => {
    await runner('valid').run('hello', schema, { timeoutMs: 20_000 });
    const cwd = calls()[0].split('\t')[0];
    expect(cwd).toContain('lead-outreach-ai-');
    expect(existsSync(cwd)).toBe(false);
  });

  it('substitutes {tmp} in args and reads the output file path for codex-style commands', async () => {
    const r = new AiRunner('codex', { command: { file: process.execPath, args: [fake, 'valid', state, '{tmp}'] } });
    await expect(r.run('x', schema, { timeoutMs: 20_000 })).resolves.toMatchObject({ motivo: 'ok' });
  });

  it('prefers out.txt over stdout in codex mode', async () => {
    const r = new AiRunner('codex', { command: { file: process.execPath, args: [fake, 'codex-like', state, '{tmp}'] } });
    await expect(r.run('x', schema, { timeoutMs: 20_000 })).resolves.toEqual({ classificazione: 'from-out-txt', motivo: 'file' });
  });

  it('unwraps the claude result envelope', async () => {
    await expect(runner('envelope').run('x', schema, { timeoutMs: 20_000 })).resolves.toMatchObject({ motivo: 'env' });
  });

  it('maps envelope is_error with an auth message to AiUnavailableError', async () => {
    await expect(runner('envelope-error').run('x', schema, { timeoutMs: 20_000 })).rejects.toBeInstanceOf(AiUnavailableError);
  });

  it('maps an auth failure on stderr to AiUnavailableError', async () => {
    await expect(runner('auth-fail').run('x', schema, { timeoutMs: 20_000 })).rejects.toBeInstanceOf(AiUnavailableError);
  });

  it.runIf(process.platform === 'win32')('runs a .cmd shim through cmd.exe', async () => {
    const shim = path.resolve('tests/fixtures/fake-ai.cmd');
    const r = new AiRunner('codex', { command: { file: shim, args: ['valid', state] } });
    await expect(r.run('x', schema, { timeoutMs: 20_000 })).resolves.toMatchObject({ motivo: 'ok' });
    expect(calls()).toHaveLength(1);
  });
});

describe('checkAi', () => {
  it('reports ok with a version', async () => {
    const res = await checkAi('claude', { command: { file: process.execPath, args: [] }, versionArgs: ['--version'] });
    expect(res.ok).toBe(true);
    expect(res.version).toMatch(/^v?\d+/);
  });
  it('reports a missing command', async () => {
    const res = await checkAi('codex', { command: { file: 'no-such-cli-xyz', args: [] } });
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });
});

describe('extractFirstJsonObject', () => {
  it('finds an object inside prose and handles braces in strings', () => {
    expect(extractFirstJsonObject('x {not json} {"a":"}{","b":{"c":1}} tail')).toEqual({ a: '}{', b: { c: 1 } });
  });
  it('returns undefined when there is none', () => {
    expect(extractFirstJsonObject('nothing')).toBeUndefined();
  });
});

describe('helpers', () => {
  it('unwrapClaudeEnvelope returns the result text, or raw stdout for non-envelopes', () => {
    expect(unwrapClaudeEnvelope('{"type":"result","result":"hi {}"}')).toBe('hi {}');
    expect(unwrapClaudeEnvelope('plain')).toBe('plain');
  });

  it('quoteForCmd rejects dangerous characters and quotes spaces', () => {
    for (const bad of ['a"b', 'a%b', 'a^b', 'a!b']) expect(() => quoteForCmd(bad)).toThrow();
    expect(quoteForCmd('a b')).toBe('"a b"');
    expect(quoteForCmd('abc')).toBe('abc');
  });

  it('buildChildEnv strips secrets but keeps the provider auth vars', () => {
    const env = {
      PATH: '/bin',
      JIRA_API_TOKEN: 'x',
      IONOS_PASSWORD: 'x',
      MY_SECRET: 'x',
      ANTHROPIC_API_KEY: 'a',
      CLAUDE_CODE_OAUTH_TOKEN: 'c',
      OPENAI_API_KEY: 'o',
      CODEX_HOME: 'h',
    };
    expect(Object.keys(buildChildEnv('claude', env)).sort()).toEqual(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME', 'PATH']);
    expect(Object.keys(buildChildEnv('codex', env)).sort()).toEqual(['CODEX_HOME', 'OPENAI_API_KEY', 'PATH']);
  });

  it('removeDirBestEffort never throws and retries once', async () => {
    let n = 0;
    const failing = (() => {
      n++;
      return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    }) as unknown as typeof import('node:fs/promises').rm;
    await expect(removeDirBestEffort('x', failing)).resolves.toBeUndefined();
    expect(n).toBe(2);
  });
});
