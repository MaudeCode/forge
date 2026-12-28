// Forge API tokens: one per MCP client, each granted only the permissions the owner picks.
// Only a token's SHA-256 hash is stored; the secret is shown once, when it is created or regenerated.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { statementCache } from './store-schema.ts';
import { retiredTokenPrefix, tokenPrefix } from './names.ts';

export const PERMISSIONS = ['read', 'dispatch', 'stop', 'dismiss', 'plans'] as const;
export type Permission = typeof PERMISSIONS[number];
export type Token = { id: string; name: string; permissions: Permission[]; createdAt: string; lastUsedAt: string | null };

const random = '[A-Za-z0-9_-]{43}', wholeSecret = new RegExp(`^${tokenPrefix}${random}$`), anySecret = new RegExp(`(?:${tokenPrefix}|${retiredTokenPrefix})${random}`, 'g');
export const redactTokens = (text: string) => text.replace(anySecret, '[redacted token]');
// Whether a bearer is presented as an API token, valid or not.
export const isTokenBearer = (bearer: string) => bearer.startsWith(tokenPrefix);
const digest = (secret: string) => createHash('sha256').update(secret).digest();
const hash = (secret: string) => digest(secret).toString('hex');
const newSecret = () => `${tokenPrefix}${randomBytes(32).toString('base64url')}`;

// Field errors for the token form, keyed by field.
export class TokenError extends Error {
  readonly fields: Record<string, string>;
  constructor(fields: Record<string, string>) { super(Object.values(fields).join('; ')); this.fields = fields; }
}
const input = z.object({ name: z.string().trim().min(1, 'Enter a name').max(100, 'Use at most 100 characters'), permissions: z.array(z.enum(PERMISSIONS)).default([]) }).strict();

type Row = { id: string; name: string; permissions: string; created_at: string; last_used_at: string | null };
const view = (row: Row): Token => ({ id: row.id, name: row.name, permissions: JSON.parse(row.permissions), createdAt: row.created_at, lastUsedAt: row.last_used_at });
const columns = 'id, name, permissions, created_at, last_used_at';

// The owner can review a token without seeing its verifier. Usage timestamps
// change independently and must not invalidate that review.
type VersionedRow = Row & { hash: string };
const revision = (row: VersionedRow) => hash(JSON.stringify([row.id, row.name, row.permissions, row.hash]));
export class TokenChanged extends Error {}
export class Tokens {
  private readonly statement: ReturnType<typeof statementCache>;
  private readonly now: () => number;
  constructor(db: DatabaseSync, now = Date.now) {
    this.statement = statementCache(db);
    this.now = now;
    // Revoked rows stay, so a name is unique only among active tokens.
    db.exec(`CREATE TABLE IF NOT EXISTS api_tokens(id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, permissions TEXT NOT NULL,
        created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS api_tokens_name ON api_tokens(name) WHERE revoked_at IS NULL;`);
  }
  private time() { return new Date(this.now()).toISOString(); }
  private get(id: string) {
    const row = this.statement(`SELECT ${columns} FROM api_tokens WHERE id = ? AND revoked_at IS NULL`).get(id) as Row | undefined;
    return row && view(row);
  }
  private parse(body: unknown, id?: string) {
    const parsed = input.safeParse(body);
    if (!parsed.success) throw new TokenError(Object.fromEntries(parsed.error.issues.map(i => [String(i.path[0] ?? 'token'), i.message])));
    const { name, permissions } = parsed.data;
    if (this.statement('SELECT 1 FROM api_tokens WHERE name = ? AND revoked_at IS NULL AND id IS NOT ?').get(name, id ?? null))
      throw new TokenError({ name: 'Another token has this name' });
    return { name, permissions: JSON.stringify([...new Set(permissions)]) };
  }
  list() {
    return (this.statement(`SELECT ${columns} FROM api_tokens WHERE revoked_at IS NULL ORDER BY created_at, rowid`).all() as Row[]).map(view);
  }
  reviewed() {
    return (this.statement(`SELECT ${columns}, hash FROM api_tokens WHERE revoked_at IS NULL ORDER BY created_at, rowid`).all() as VersionedRow[])
      .map(row => ({ ...view(row), revision: revision(row) }));
  }
  private expected(id: string, match?: string) {
    const row = this.statement(`SELECT ${columns}, hash FROM api_tokens WHERE id = ? AND revoked_at IS NULL`).get(id) as VersionedRow | undefined;
    if (match !== undefined && (!row || revision(row) !== match)) throw new TokenChanged();
    return row;
  }
  private change(row: VersionedRow, assignment: 'name = ?, permissions = ?' | 'hash = ?' | 'revoked_at = ?', ...values: string[]) {
    const result = this.statement(`UPDATE api_tokens SET ${assignment}
      WHERE id = ? AND revoked_at IS NULL AND hash = ? AND name = ? AND permissions = ?`)
      .run(...values, row.id, row.hash, row.name, row.permissions);
    if (!result.changes) throw new TokenChanged();
  }
  create(body: unknown) {
    const { name, permissions } = this.parse(body), id = randomUUID(), secret = newSecret();
    this.statement('INSERT INTO api_tokens(id, name, hash, permissions, created_at) VALUES(?, ?, ?, ?, ?)').run(id, name, hash(secret), permissions, this.time());
    return { token: this.get(id)!, secret };
  }
  update(id: string, body: unknown, match?: string) {
    const row = this.expected(id, match);
    if (!row) return undefined;
    const { name, permissions } = this.parse(body, id);
    this.change(row, 'name = ?, permissions = ?', name, permissions);
    return this.get(id);
  }
  // A new secret for the same token: the old one stops working at once.
  regenerate(id: string, match?: string) {
    const row = this.expected(id, match);
    if (!row) return undefined;
    const secret = newSecret();
    this.change(row, 'hash = ?', hash(secret));
    return { token: this.get(id)!, secret };
  }
  revoke(id: string, match?: string) {
    const row = this.expected(id, match);
    if (!row) return false;
    this.change(row, 'revoked_at = ?', this.time());
    return true;
  }
  // The active token a secret belongs to. Use is recorded at most once a minute per token.
  authenticate(secret: string) {
    if (!wholeSecret.test(secret)) return undefined;
    const presented = digest(secret);
    const row = this.statement(`SELECT ${columns}, hash FROM api_tokens WHERE hash = ? AND revoked_at IS NULL`).get(presented.toString('hex')) as (Row & { hash: string }) | undefined;
    if (!row) return undefined;
    const stored = Buffer.from(row.hash, 'hex');
    if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) return undefined;
    if (!row.last_used_at || this.now() - Date.parse(row.last_used_at) >= 60_000) {
      row.last_used_at = this.time();
      this.statement('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(row.last_used_at, row.id);
    }
    return view(row);
  }
}
