import { describe, expect, it } from 'vitest';
import type { SecretStore } from '../../../src/server/config/secrets.js';

/** Shared contract: any SecretStore implementation must satisfy it. */
export function secretStoreContract(
  name: string,
  make: () => SecretStore,
  keyFor: (label: string) => string = (l) => l,
): void {
  describe(`${name} contract`, () => {
    it('returns null for a missing key', async () => {
      expect(await make().get(keyFor('missing'))).toBeNull();
    });
    it('sets and gets a value', async () => {
      const s = make();
      const k = keyFor('mailbox:a@b.it');
      await s.set(k, 'pw');
      expect(await s.get(k)).toBe('pw');
    });
    it('overwrites a value', async () => {
      const s = make();
      const k = keyFor('k');
      await s.set(k, '1');
      await s.set(k, '2');
      expect(await s.get(k)).toBe('2');
    });
    it('deletes a value and tolerates deleting a missing one', async () => {
      const s = make();
      const k = keyFor('k');
      await s.set(k, '1');
      await s.delete(k);
      expect(await s.get(k)).toBeNull();
      await expect(s.delete(k)).resolves.toBeUndefined();
    });
  });
}
