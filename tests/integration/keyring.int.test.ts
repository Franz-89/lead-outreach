import { randomUUID } from 'node:crypto';
import { afterEach } from 'vitest';
import { KeyringSecretStore } from '../../src/server/config/secrets.js';
import { secretStoreContract } from '../server/config/secret-store-contract.js';

// Touches the real OS keyring, but only under the separate service `lead-outreach-test`.
const created = new Set<string>();
const store = new KeyringSecretStore('lead-outreach-test');

afterEach(async () => {
  for (const key of created) await store.delete(key);
  created.clear();
});

secretStoreContract('KeyringSecretStore', () => store, (label) => {
  const key = `test-${randomUUID()}:${label}`;
  created.add(key);
  return key;
});
