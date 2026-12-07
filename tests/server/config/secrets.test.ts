import { describe, expect, it } from 'vitest';
import { KeyringSecretStore, MemorySecretStore, type KeyringEntry } from '../../../src/server/config/secrets.js';
import { secretStoreContract } from './secret-store-contract.js';

// The OS keyring implementation is exercised only by tests/integration/keyring.int.test.ts.
secretStoreContract('MemorySecretStore', () => new MemorySecretStore());

describe('KeyringSecretStore error handling (fake Entry, no OS keyring)', () => {
  const failing = (): KeyringEntry => ({
    getPassword: () => {
      throw new Error('keychain locked');
    },
    setPassword: () => {
      throw new Error('keychain locked');
    },
    deletePassword: () => {
      throw new Error('keychain locked');
    },
  });

  it('rethrows backend errors instead of masking them', async () => {
    const s = new KeyringSecretStore('svc', failing);
    await expect(s.get('k')).rejects.toThrow('keychain locked');
    await expect(s.delete('k')).rejects.toThrow('keychain locked');
    await expect(s.set('k', 'v')).rejects.toThrow('keychain locked');
  });
  it('treats null/false from the backend as a missing entry', async () => {
    const s = new KeyringSecretStore('svc', () => ({
      getPassword: () => null,
      setPassword: () => undefined,
      deletePassword: () => false,
    }));
    expect(await s.get('k')).toBeNull();
    await expect(s.delete('k')).resolves.toBeUndefined();
  });
});
