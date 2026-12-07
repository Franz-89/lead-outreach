import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SecretStore } from '../config/secrets.js';

/** Keyring key of the token that MCP clients present. */
export const MCP_TOKEN_KEY = 'mcp-token';

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * The bearer token of the MCP endpoint: 32 random bytes (base64url), generated on first use and kept only in the
 * secret store (OS keyring; memory in mock mode). It is never logged; the one place that returns it is the
 * settings endpoint that shows the client configuration.
 */
export class McpTokenStore {
  private pending: Promise<string> | null = null;

  constructor(private readonly secrets: SecretStore) {}

  /** The current token; created and stored when there is none (concurrent first calls create one). */
  get(): Promise<string> {
    this.pending ??= this.load().catch((err: unknown) => {
      this.pending = null;
      throw err;
    });
    return this.pending;
  }

  /** Replaces the token: every client has to be configured again. */
  async regenerate(): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.secrets.set(MCP_TOKEN_KEY, token);
    this.pending = Promise.resolve(token);
    return token;
  }

  /** Constant-time comparison. A missing or malformed candidate, or an unreadable keyring, is simply false. */
  async verify(candidate: string | undefined): Promise<boolean> {
    if (candidate === undefined || candidate === '') return false;
    try {
      const token = await this.get();
      // Hashing makes both buffers 32 bytes, so the comparison never depends on the length of the candidate.
      return timingSafeEqual(sha256(candidate), sha256(token));
    } catch {
      // The keyring cannot be read: fail closed.
      return false;
    }
  }

  /** The token of an `Authorization: Bearer …` header, or undefined. */
  static bearer(header: string | undefined): string | undefined {
    const match = /^Bearer +(\S+)$/i.exec(header ?? '');
    return match?.[1];
  }

  private async load(): Promise<string> {
    const existing = await this.secrets.get(MCP_TOKEN_KEY);
    if (existing) return existing;
    return this.regenerate();
  }
}
