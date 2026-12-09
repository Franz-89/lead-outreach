import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleLauncherMessage, requestUpdateCheck } from '../../src/server/update/launcher-ipc.js';
import { readUpdateStatus } from '../../src/server/update/status.js';
import { LocalSettingsSchema } from '../../src/server/config/local-settings.js';
import { makeHarness } from './api/harness.js';

const status = { current: '0.1.0', checkedAt: '2026-12-09T10:00:00.000Z', latest: '0.2.0', state: 'idle', error: null, rejected: [], autoUpdate: true };
const original = process.send;
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lo-upd-')); });
afterEach(() => {
  process.send = original;
  delete process.env.LEAD_OUTREACH_LAUNCHER;
  delete process.env.LEAD_OUTREACH_UPDATE_STATUS;
  rmSync(dir, { recursive: true, force: true });
});

describe('launcher IPC', () => {
  it('runs the shutdown callback only for {type:"shutdown"}', () => {
    const cb = vi.fn();
    for (const m of [null, 'shutdown', {}, { type: 'other' }]) handleLauncherMessage(m, cb);
    expect(cb).not.toHaveBeenCalled();
    handleLauncherMessage({ type: 'shutdown' }, cb);
    expect(cb).toHaveBeenCalledOnce();
  });

  it('requestUpdateCheck is a no-op without a channel and sends check-updates with one', () => {
    process.send = undefined;
    expect(requestUpdateCheck()).toBe(false);
    const send = vi.fn(() => true);
    process.send = send as unknown as typeof process.send;
    expect(requestUpdateCheck()).toBe(true);
    expect(send).toHaveBeenCalledWith({ type: 'check-updates' });
  });
});

describe('update status file', () => {
  it('parses a valid file; missing, broken or invalid files give null', () => {
    const file = join(dir, 's.json');
    expect(readUpdateStatus(file)).toBeNull();
    writeFileSync(file, JSON.stringify(status));
    expect(readUpdateStatus(file)?.latest).toBe('0.2.0');
    writeFileSync(file, '{nope');
    expect(readUpdateStatus(file)).toBeNull();
    writeFileSync(file, JSON.stringify({ ...status, state: 'weird' }));
    expect(readUpdateStatus(file)).toBeNull();
  });
});

describe('local settings autoUpdate', () => {
  it('defaults to true and stays strict', () => {
    expect(LocalSettingsSchema.parse({}).autoUpdate).toBe(true);
    expect(() => LocalSettingsSchema.parse({ autoUpdate: 'yes' })).toThrow();
  });
});

describe('version routes', () => {
  it('GET /version without the launcher: package version, launcher false, status null', async () => {
    const h = await makeHarness();
    const res = await h.inject('GET', '/api/version');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ launcher: false, status: null, autoUpdate: true });
    expect(res.json.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('GET /version with the launcher reads the status file', async () => {
    const file = join(dir, 's.json');
    writeFileSync(file, JSON.stringify(status));
    process.env.LEAD_OUTREACH_LAUNCHER = '1';
    process.env.LEAD_OUTREACH_UPDATE_STATUS = file;
    process.send = vi.fn(() => true) as unknown as typeof process.send;
    const h = await makeHarness();
    const res = await h.inject('GET', '/api/version');
    expect(res.json.launcher).toBe(true);
    expect(res.json.status).toEqual(status);
  });

  it('PUT /settings/auto-update saves the switch and keeps the rest; rejects a bad body', async () => {
    const h = await makeHarness();
    const res = await h.inject('PUT', '/api/settings/auto-update', { enabled: false });
    expect(res.json).toEqual({ autoUpdate: false });
    expect(h.settings.current.autoUpdate).toBe(false);
    expect(h.settings.current.mailboxes).toHaveLength(1);
    expect((await h.inject('PUT', '/api/settings/auto-update', { enabled: 'x' })).status).toBe(400);
    expect((await h.inject('GET', '/api/version')).json.autoUpdate).toBe(false);
  });

  it('POST /version/check is 409 in Italian without the launcher, and sends check-updates with it', async () => {
    const h = await makeHarness();
    const no = await h.inject('POST', '/api/version/check', {});
    expect(no.status).toBe(409);
    expect(no.json.message).toMatch(/start\.cmd/);
    process.env.LEAD_OUTREACH_LAUNCHER = '1';
    const send = vi.fn(() => true);
    process.send = send as unknown as typeof process.send;
    expect((await h.inject('POST', '/api/version/check', {})).json).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith({ type: 'check-updates' });
  });

  it('refuses a foreign Host', async () => {
    const h = await makeHarness();
    expect((await h.inject('GET', '/api/version', undefined, { host: 'evil.example' })).status).toBeGreaterThanOrEqual(400);
  });
});
