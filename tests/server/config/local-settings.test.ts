import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSettings, saveSettings } from '../../../src/server/config/local-settings.js';
import { makeTempDir } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));
function temp(): string {
  const t = makeTempDir();
  cleanups.push(t.cleanup);
  return t.dir;
}

const mailbox = {
  address: 'a@example.it',
  displayName: 'A',
  firstUseDate: '2026-12-01',
};

describe('local settings', () => {
  it('returns defaults when the file is missing', () => {
    expect(loadSettings(temp())).toEqual({ ai: { provider: 'claude' }, mailboxes: [], autoUpdate: true });
  });
  it('round-trips and applies IONOS defaults to mailboxes', () => {
    const dir = temp();
    const saved = saveSettings(
      { ai: { provider: 'codex' }, mailboxes: [mailbox], jira: { baseUrl: 'https://x.atlassian.net', email: 'me@x.it' } },
      dir,
    );
    expect(saved.mailboxes[0]).toMatchObject({
      smtpHost: 'smtp.ionos.it',
      smtpPort: 465,
      imapHost: 'imap.ionos.it',
      imapPort: 993,
    });
    expect(loadSettings(dir)).toEqual(saved);
  });
  it('ignores the pausedSpaces key of older versions: the pause now lives in the shared configuration', () => {
    const dir = temp();
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ mailboxes: [mailbox], pausedSpaces: ['LO'] }));
    const loaded = loadSettings(dir);
    expect(loaded).not.toHaveProperty('pausedSpaces');
    expect(loaded.mailboxes).toHaveLength(1);
  });
  it('rejects unknown keys such as a password on load', () => {
    const dir = temp();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ ai: { provider: 'claude' }, mailboxes: [{ ...mailbox, password: 'secret' }] }),
    );
    expect(() => loadSettings(dir)).toThrow();
  });
  it('rejects unknown keys on save and writes nothing', () => {
    const dir = temp();
    expect(() => saveSettings({ ai: { provider: 'claude' }, mailboxes: [], token: 'x' } as never, dir)).toThrow();
    expect(() => readFileSync(join(dir, 'settings.json'))).toThrow();
  });
  it('rejects an invalid provider and non-ISO firstUseDate', () => {
    expect(() => saveSettings({ ai: { provider: 'gpt' } } as never, temp())).toThrow();
    expect(() => saveSettings({ ai: { provider: 'claude' }, mailboxes: [{ ...mailbox, firstUseDate: 'yesterday' }] }, temp())).toThrow();
  });
  it('accepts optional dkimSelectors and rejects an empty or non-string list', () => {
    const saved = saveSettings({ mailboxes: [{ ...mailbox, dkimSelectors: ['sel1'] }] }, temp());
    expect(saved.mailboxes[0]?.dkimSelectors).toEqual(['sel1']);
    expect(() => saveSettings({ mailboxes: [{ ...mailbox, dkimSelectors: [] }] }, temp())).toThrow();
    expect(() => saveSettings({ mailboxes: [{ ...mailbox, dkimSelectors: [1] }] } as never, temp())).toThrow();
  });

  it('stores webhooks with a keyring key, off by default, http(s) only, and never a secret', () => {
    const hook = { id: 'wh_abcdefghij', url: 'https://hooks.example.test/in', secretKey: 'webhook:wh_abcdefghij', events: ['draft.created'] };
    const dir = temp();
    const saved = saveSettings({ webhooks: [hook] }, dir);
    expect(saved.webhooks).toEqual([{ ...hook, enabled: false }]);
    expect(loadSettings(dir).webhooks).toEqual([{ ...hook, enabled: false }]);
    expect(() => saveSettings({ webhooks: [{ ...hook, url: 'ftp://x.test' }] }, temp())).toThrow();
    expect(() => saveSettings({ webhooks: [{ ...hook, url: 'file:///etc/passwd' }] }, temp())).toThrow();
    expect(() => saveSettings({ webhooks: [{ ...hook, secret: 'plain-text' }] } as never, temp())).toThrow();
    expect(() => saveSettings({ webhooks: [{ ...hook, events: ['mail.sent'] }] } as never, temp())).toThrow();
  });
});

