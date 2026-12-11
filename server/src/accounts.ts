// Accounts. Every visitor starts as a guest, with:
//   - a public ID, shown to others and used to make someone an owner
//   - a secret key, kept only in the owner's browser (in a cookie), which
//     proves who they are; also shown to them as their "sign-in code"
// A guest can add an email and password to make it a full account, and then
// log in on any device. Each login gets its own session key, so signing out
// on one device leaves the others signed in.
//
// The server stores only hashes of keys. Keys are long and random, so unlike
// passwords they cannot be guessed, and a fast hash (SHA-256) is enough;
// passwords get a slow one (passwords.ts).
import { createHash, randomBytes, randomInt } from 'node:crypto'
import type { Database } from './db.ts'

export interface Account {
  id: string
  displayName: string
  /** Whether an email (and password) is connected. */
  hasEmail: boolean
  /** The connected email; only ever sent to the account's own browser. */
  email: string | null
  /** Whether the email was confirmed by clicking the link sent to it. */
  emailVerified: boolean
}

interface AccountRow {
  id: string
  display_name: string
  email: string | null
  email_verified_at: number | null
}

const ACCOUNT_COLUMNS = 'accounts.id, accounts.display_name, accounts.email, accounts.email_verified_at'
const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789' // no look-alike characters
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/ // 32 random bytes, base64url
const MAX_NAME_LENGTH = 32
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function randomId(length: number): string {
  return Array.from({ length }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join('')
}

function newKey(): string {
  return randomBytes(32).toString('base64url')
}

function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    displayName: row.display_name,
    hasEmail: row.email !== null,
    email: row.email,
    emailVerified: row.email_verified_at !== null,
  }
}

/**
 * Cleans up a display name typed by a person: no control characters,
 * whitespace collapsed, at most 32 characters. Returns null if nothing usable
 * is left.
 */
export function normalizeDisplayName(input: unknown, maxLength = MAX_NAME_LENGTH): string | null {
  if (typeof input !== 'string') return null
  const name = input
    .replace(/[\p{Cc}\p{Cf}]/gu, '') // invisible and control characters
    .replace(/\s+/g, ' ')
    .trim()
  if (name.length === 0) return null
  return [...name].slice(0, maxLength).join('').trim()
}

/** An email in one canonical form (lower case, no spaces), or null if it does not look like one. */
export function normalizeEmail(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const email = input.trim().toLowerCase()
  return email.length <= 254 && EMAIL_PATTERN.test(email) ? email : null
}

export class AccountStore {
  private readonly db: Database

  constructor(db: Database) {
    this.db = db
  }

  /** Makes a new guest account. The key is returned only here; keep it safe. */
  create(displayName?: string | null): { account: Account; key: string } {
    const name = normalizeDisplayName(displayName) ?? `Guest ${100 + randomInt(900)}`
    const key = newKey()
    const insert = this.db.prepare('INSERT INTO accounts (id, key_hash, display_name) VALUES (?, ?, ?)')
    for (;;) {
      const id = randomId(10)
      try {
        insert.run(id, hashKey(key), name)
        return { account: this.get(id)!, key }
      } catch (err) {
        // A clash with an existing ID is astronomically unlikely; try another.
        if (!/UNIQUE constraint failed: accounts\.id/.test(String(err))) throw err
      }
    }
  }

  /** The account a key belongs to (its own key or one of its sessions), or null. */
  authenticate(key: string | undefined): Account | null {
    if (!key || !KEY_PATTERN.test(key)) return null
    const hash = hashKey(key)
    const row =
      (this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE key_hash = ?`).get(hash) as
        | AccountRow
        | undefined) ??
      (this.db
        .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM sessions JOIN accounts ON accounts.id = sessions.account_id WHERE sessions.key_hash = ?`)
        .get(hash) as AccountRow | undefined)
    return row ? toAccount(row) : null
  }

  get(id: string): Account | null {
    const row = this.db.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`).get(id) as
      | AccountRow
      | undefined
    return row ? toAccount(row) : null
  }

  /** Changes a display name; returns null if the new name is not usable. */
  rename(id: string, displayName: unknown): Account | null {
    const name = normalizeDisplayName(displayName)
    if (!name) return null
    this.db.prepare('UPDATE accounts SET display_name = ? WHERE id = ?').run(name, id)
    return this.get(id)
  }

  // --- Email and password ----------------------------------------------------

  /** The account with this (normalised) email, with its password hash. */
  findByEmail(email: string): { account: Account; passwordHash: string | null } | null {
    const row = this.db
      .prepare(`SELECT ${ACCOUNT_COLUMNS}, accounts.password_hash FROM accounts WHERE email = ?`)
      .get(email) as (AccountRow & { password_hash: string | null }) | undefined
    return row ? { account: toAccount(row), passwordHash: row.password_hash } : null
  }

  /** Connects an email and password; false if another account has that email. */
  setEmailAndPassword(id: string, email: string, passwordHash: string): boolean {
    try {
      this.db
        .prepare('UPDATE accounts SET email = ?, password_hash = ?, email_verified_at = NULL WHERE id = ?')
        .run(email, passwordHash, id)
      return true
    } catch (err) {
      if (/UNIQUE constraint failed: accounts\.email/.test(String(err))) return false
      throw err
    }
  }

  setPassword(id: string, passwordHash: string): void {
    this.db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(passwordHash, id)
  }

  /** Marks the email confirmed, if it is still the account's email. */
  markEmailVerified(id: string, email: string): boolean {
    const result = this.db
      .prepare('UPDATE accounts SET email_verified_at = ? WHERE id = ? AND email = ?')
      .run(Date.now(), id, email)
    return result.changes > 0
  }

  // --- Sessions (logins of email accounts) -----------------------------------

  /** A new session key for the account; it signs this browser in. */
  createSession(accountId: string): string {
    const key = newKey()
    this.db
      .prepare('INSERT INTO sessions (key_hash, account_id, created_at) VALUES (?, ?, ?)')
      .run(hashKey(key), accountId, Date.now())
    return key
  }

  /** Ends one session; false if the key was not a session (e.g. a guest key). */
  deleteSession(key: string | undefined): boolean {
    if (!key || !KEY_PATTERN.test(key)) return false
    return this.db.prepare('DELETE FROM sessions WHERE key_hash = ?').run(hashKey(key)).changes > 0
  }

  /** Signs the account out everywhere, e.g. after its password is reset. */
  deleteAllSessions(accountId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE account_id = ?').run(accountId)
  }

  // --- Links sent by email ---------------------------------------------------

  /** A one-time token for a link, valid for `validForMs`. */
  createEmailToken(accountId: string, purpose: 'verify' | 'reset', email: string, validForMs: number): string {
    const token = newKey()
    this.db
      .prepare('INSERT INTO email_tokens (token_hash, account_id, purpose, email, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(hashKey(token), accountId, purpose, email, Date.now() + validForMs)
    return token
  }

  /** Uses up a token: who it was for, or null if it is unknown, used or expired. */
  consumeEmailToken(token: unknown, purpose: 'verify' | 'reset'): { accountId: string; email: string } | null {
    if (typeof token !== 'string' || !KEY_PATTERN.test(token)) return null
    const now = Date.now()
    const row = this.db
      .prepare(
        'SELECT account_id, email FROM email_tokens WHERE token_hash = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?',
      )
      .get(hashKey(token), purpose, now) as { account_id: string; email: string } | undefined
    if (!row) return null
    this.db.prepare('UPDATE email_tokens SET used_at = ? WHERE token_hash = ?').run(now, hashKey(token))
    return { accountId: row.account_id, email: row.email }
  }
}
