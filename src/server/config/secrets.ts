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

/** OS keyring (Windows Credential Manager / macOS Keychain). */
export class KeyringSecretStore implements SecretStore {
  constructor(private readonly service: string = SERVICE_NAME) {}

  async get(key: string): Promise<string | null> {
    try {
      return new Entry(this.service, key).getPassword() ?? null;
    } catch {
      return null; // missing entry (backends differ on null vs throw)
    }
  }
  async set(key: string, value: string): Promise<void> {
    new Entry(this.service, key).setPassword(value);
  }
  async delete(key: string): Promise<void> {
    try {
      new Entry(this.service, key).deletePassword();
    } catch {
      // deleting a missing entry is a no-op
    }
  }
}
