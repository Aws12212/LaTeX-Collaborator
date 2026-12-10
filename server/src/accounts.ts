// Guest accounts: no password or email. Each account has two values:
//   - a public ID, shown to others and used to make someone an owner
//   - a secret key, kept only in the owner's browser (in a cookie), which
//     proves who they are
// The server stores only a hash of each key. These keys are long and random,
// so unlike passwords they cannot be guessed, and a fast hash (SHA-256) is
// enough; a slow one like bcrypt only helps against guessable secrets.
import { createHash, randomBytes, randomInt } from 'node:crypto'
import type { Database } from './db.ts'

export interface Account {
  id: string
  displayName: string
  /** Whether an email is connected; always false until email accounts exist. */
  hasEmail: boolean
}

interface AccountRow {
  id: string
  display_name: string
  email: string | null
}

const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789' // no look-alike characters
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/ // 32 random bytes, base64url
const MAX_NAME_LENGTH = 32

function randomId(length: number): string {
  return Array.from({ length }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join('')
}

function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

function toAccount(row: AccountRow): Account {
  return { id: row.id, displayName: row.display_name, hasEmail: row.email !== null }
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

export class AccountStore {
  private readonly db: Database

  constructor(db: Database) {
    this.db = db
  }

  /** Makes a new guest account. The key is returned only here; keep it safe. */
  create(displayName?: string | null): { account: Account; key: string } {
    const name = normalizeDisplayName(displayName) ?? `Guest ${100 + randomInt(900)}`
    const key = randomBytes(32).toString('base64url')
    const insert = this.db.prepare('INSERT INTO accounts (id, key_hash, display_name) VALUES (?, ?, ?)')
    for (;;) {
      const id = randomId(10)
      try {
        insert.run(id, hashKey(key), name)
        return { account: { id, displayName: name, hasEmail: false }, key }
      } catch (err) {
        // A clash with an existing ID is astronomically unlikely; try another.
        if (!/UNIQUE constraint failed: accounts\.id/.test(String(err))) throw err
      }
    }
  }

  /** The account a secret key belongs to, or null. */
  authenticate(key: string | undefined): Account | null {
    if (!key || !KEY_PATTERN.test(key)) return null
    const row = this.db
      .prepare('SELECT id, display_name, email FROM accounts WHERE key_hash = ?')
      .get(hashKey(key)) as AccountRow | undefined
    return row ? toAccount(row) : null
  }

  get(id: string): Account | null {
    const row = this.db
      .prepare('SELECT id, display_name, email FROM accounts WHERE id = ?')
      .get(id) as AccountRow | undefined
    return row ? toAccount(row) : null
  }

  /** Changes a display name; returns null if the new name is not usable. */
  rename(id: string, displayName: unknown): Account | null {
    const name = normalizeDisplayName(displayName)
    if (!name) return null
    this.db.prepare('UPDATE accounts SET display_name = ? WHERE id = ?').run(name, id)
    return this.get(id)
  }
}
