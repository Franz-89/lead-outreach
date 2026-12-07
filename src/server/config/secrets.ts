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

/** OS keyring (Windows Credential Manager / macOS Keychain), service `lead-outreach`. */
export class KeyringSecretStore implements SecretStore {
  async get(key: string): Promise<string | null> {
    return new Entry(SERVICE_NAME, key).getPassword() ?? null;
  }
  async set(key: string, value: string): Promise<void> {
    new Entry(SERVICE_NAME, key).setPassword(value);
  }
  async delete(key: string): Promise<void> {
    new Entry(SERVICE_NAME, key).deletePassword();
  }
}
