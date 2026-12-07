import { MemorySecretStore } from '../../../src/server/config/secrets.js';
import { secretStoreContract } from './secret-store-contract.js';

// The OS keyring implementation is exercised only by tests/integration/keyring.int.test.ts.
secretStoreContract('MemorySecretStore', () => new MemorySecretStore());
