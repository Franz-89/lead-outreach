import { describe, expect, it } from 'vitest';
import { MemorySecretStore, type SecretStore } from '../../../src/server/config/secrets.js';

// Shared contract: any SecretStore implementation must satisfy it.
// The OS keyring implementation is deliberately not exercised here.
function contract(name: string, make: () => SecretStore): void {
  describe(`${name} contract`, () => {
    it('returns null for a missing key', async () => {
      expect(await make().get('jira-token')).toBeNull();
    });
    it('sets and gets a value', async () => {
      const s = make();
      await s.set('mailbox:a@b.it', 'pw');
      expect(await s.get('mailbox:a@b.it')).toBe('pw');
    });
    it('overwrites a value', async () => {
      const s = make();
      await s.set('k', '1');
      await s.set('k', '2');
      expect(await s.get('k')).toBe('2');
    });
    it('deletes a value and tolerates deleting a missing one', async () => {
      const s = make();
      await s.set('k', '1');
      await s.delete('k');
      expect(await s.get('k')).toBeNull();
      await expect(s.delete('k')).resolves.toBeUndefined();
    });
  });
}

contract('MemorySecretStore', () => new MemorySecretStore());
