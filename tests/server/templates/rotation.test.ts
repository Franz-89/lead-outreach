import { describe, expect, it } from 'vitest';
import { openDb } from '../../../src/server/db/index.js';
import { sendLog } from '../../../src/server/db/schema.js';
import { pickTemplate, templateUsage, type Usage } from '../../../src/server/templates/rotation.js';
import { newTemplateId } from '../../../src/server/templates/model.js';
import { type Template } from '../../../src/shared/schemas.js';

const tpl = (id: string, disabled?: boolean): Template => ({
  id, spaceKey: 'LO', language: 'it', kind: 'first', subject: 's', body: 'b', createdAt: '2026-01-01T00:00:00Z', ...(disabled ? { disabled } : {}),
});

describe('pickTemplate', () => {
  it('prefers never-used templates, in array order', () => {
    const c = [tpl('a'), tpl('b'), tpl('c')];
    const usage: Usage[] = [{ templateId: 'a', lastUsedAt: '2026-01-02T00:00:00Z', lastRecipientDomain: 'x.it' }];
    expect(pickTemplate(c, usage, 'y.it')?.id).toBe('b');
  });

  it('picks the least recently used', () => {
    const c = [tpl('a'), tpl('b')];
    const usage: Usage[] = [
      { templateId: 'a', lastUsedAt: '2026-01-05T00:00:00Z', lastRecipientDomain: 'x.it' },
      { templateId: 'b', lastUsedAt: '2026-01-03T00:00:00Z', lastRecipientDomain: 'x.it' },
    ];
    expect(pickTemplate(c, usage, 'y.it')?.id).toBe('b');
  });

  it('never picks the template last used on the same domain', () => {
    const c = [tpl('a'), tpl('b')];
    const usage: Usage[] = [
      { templateId: 'a', lastUsedAt: '2026-01-01T00:00:00Z', lastRecipientDomain: 'Same.it' },
      { templateId: 'b', lastUsedAt: '2026-01-09T00:00:00Z', lastRecipientDomain: 'other.it' },
    ];
    expect(pickTemplate(c, usage, 'same.it')?.id).toBe('b');
  });

  it('returns null when every candidate is excluded, disabled or absent', () => {
    const usage: Usage[] = [{ templateId: 'a', lastUsedAt: '2026-01-01T00:00:00Z', lastRecipientDomain: 'same.it' }];
    expect(pickTemplate([tpl('a')], usage, 'same.it')).toBeNull();
    expect(pickTemplate([tpl('a', true)], [], 'x.it')).toBeNull();
    expect(pickTemplate([], [], 'x.it')).toBeNull();
  });

  it('uses each of 200 variants exactly once over 200 sends', () => {
    const c = Array.from({ length: 200 }, (_, i) => tpl(`t${i}`));
    const usage = new Map<string, Usage>();
    const seen = new Set<string>();
    for (let n = 0; n < 200; n++) {
      const picked = pickTemplate(c, [...usage.values()], `d${n}.it`);
      expect(picked).not.toBeNull();
      seen.add(picked!.id);
      usage.set(picked!.id, {
        templateId: picked!.id,
        lastUsedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
        lastRecipientDomain: `d${n}.it`,
      });
    }
    expect(seen.size).toBe(200);
  });
});

describe('newTemplateId', () => {
  it('has the t_ + 10 base32 shape and is not constant', () => {
    const a = newTemplateId();
    expect(a).toMatch(/^t_[a-z2-7]{10}$/);
    expect(newTemplateId()).not.toBe(a);
  });
});

describe('templateUsage', () => {
  it('returns the latest counted send per template with its recipient domain', () => {
    const db = openDb(':memory:');
    const row = (n: number, templateId: string | null, recipient: string, sentAt: string, result: 'sent' | 'claimed' | 'failed', spaceKey = 'LO') => ({
      mailbox: 'm@x.it', spaceKey, issueKey: `LO-${n}`, recipient, messageId: `<${n}@x>`, kind: 'first' as const, templateId, sentAt, result,
    });
    db.insert(sendLog).values([
      row(1, 'a', 'u@old.it', '2026-01-01T10:00:00Z', 'sent'),
      row(2, 'a', 'u@New.IT', '2026-01-02T10:00:00Z', 'sent'),
      row(3, 'a', 'u@failed.it', '2026-01-03T10:00:00Z', 'failed'),
      row(4, 'b', 'u@b.it', '2026-01-02T09:00:00Z', 'claimed'),
      row(5, null, 'u@n.it', '2026-01-02T09:00:00Z', 'sent'),
      row(6, 'c', 'u@c.it', '2026-01-02T09:00:00Z', 'sent', 'OTHER'),
    ]).run();
    const usage = templateUsage(db, 'LO', 'it').sort((x, y) => x.templateId.localeCompare(y.templateId));
    expect(usage).toEqual([
      { templateId: 'a', lastUsedAt: '2026-01-02T10:00:00Z', lastRecipientDomain: 'new.it' },
      { templateId: 'b', lastUsedAt: '2026-01-02T09:00:00Z', lastRecipientDomain: 'b.it' },
    ]);
  });
});
