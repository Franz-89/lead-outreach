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
  checkAi,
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
