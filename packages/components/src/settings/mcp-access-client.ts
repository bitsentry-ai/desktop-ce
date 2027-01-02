export interface McpAccessState {
  /** Where other apps connect, or null before the first key. */
  url: string | null;
  /** True when BitSentry cannot listen on `url`. */
  isPortTaken?: boolean;
  keys: Array<{ id: string; name: string; prefix: string; createdAt: string; lastUsedAt: string | null; expiresAt?: string }>;
}

/** Manages the personal keys that let other apps use BitSentry over MCP. */
export interface McpAccessClientPort {
  get(): Promise<McpAccessState>;
  /** True for a product whose keys stop after `expiresInDays`. */
  keysExpire?: boolean;
  /** Returns the whole key, which cannot be read again later. */
  createKey(name: string, expiresInDays: number): Promise<{ key: string }>;
  deleteKey(id: string): Promise<void>;
  /** Only for a product that listens on a port of this computer. */
  changePort?(): Promise<void>;
}
