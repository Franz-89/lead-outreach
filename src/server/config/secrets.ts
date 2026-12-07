import { Entry } from '@napi-rs/keyring';

export const SERVICE_NAME = 'lead-outreach';

/** Keys: `jira-token`, `mailbox:{address}`. */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemorySecretStore implements SecretStore {
  private readonly data = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
}

/** The slice of @napi-rs/keyring's Entry that we use (injectable for tests). */
export interface KeyringEntry {
  getPassword(): string | null | undefined;
  setPassword(password: string): void;
  deletePassword(): boolean;
}
export type KeyringEntryFactory = (service: string, key: string) => KeyringEntry;

/**
 * OS keyring (Windows Credential Manager / macOS Keychain).
 * @napi-rs/keyring reports a missing entry without throwing (get -> null, delete -> false),
 * so real backend failures (locked keychain, access denied) propagate to the caller.
 */
export class KeyringSecretStore implements SecretStore {
  constructor(
    private readonly service: string = SERVICE_NAME,
    private readonly entry: KeyringEntryFactory = (service, key) => new Entry(service, key),
  ) {}

  async get(key: string): Promise<string | null> {
    return this.entry(this.service, key).getPassword() ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    this.entry(this.service, key).setPassword(value);
  }
  async delete(key: string): Promise<void> {
    this.entry(this.service, key).deletePassword();
  }
}
