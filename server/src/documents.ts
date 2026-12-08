// Documents that have owners. A document is created here, by an account,
// which becomes its first owner. Documents opened by link before accounts
// existed are not in this table; they have no owners and stay open to all.
import { randomInt } from 'node:crypto'
import { transaction, type Database } from './db.ts'

export interface DocumentInfo {
  id: string
  createdBy: string
  timeZone: string
}

export interface Owner {
  id: string
  displayName: string
}

const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789' // no look-alike characters

/** The time zone used when none (or an invalid one) is given. */
export const DEFAULT_TIME_ZONE = 'UTC'

/**
 * Whether `value` is a time zone name this server knows, such as
 * "America/Toronto". Building a date formatter with an unknown zone throws,
 * which makes a reliable check.
 */
export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

export class DocumentStore {
  private readonly db: Database

  constructor(db: Database) {
    this.db = db
  }

  /** Creates a document owned by `ownerId` and returns it. */
  create(ownerId: string, timeZone: string): DocumentInfo {
    const insertDocument = this.db.prepare(
      'INSERT INTO documents (id, created_by, time_zone) VALUES (?, ?, ?)',
    )
    const insertOwner = this.db.prepare(
      'INSERT INTO document_owners (document_id, account_id) VALUES (?, ?)',
    )
    for (;;) {
      const id = Array.from({ length: 12 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join('')
      try {
        // Both rows or neither: a document must never exist without its owner.
        transaction(this.db, () => {
          insertDocument.run(id, ownerId, timeZone)
          insertOwner.run(id, ownerId)
        })
        return { id, createdBy: ownerId, timeZone }
      } catch (err) {
        if (!/UNIQUE constraint failed: documents\.id/.test(String(err))) throw err
      }
    }
  }

  /** The document's record, or null if it has none (no owners). */
  get(id: string): DocumentInfo | null {
    const row = this.db
      .prepare('SELECT id, created_by, time_zone FROM documents WHERE id = ?')
      .get(id) as { id: string; created_by: string; time_zone: string } | undefined
    return row ? { id: row.id, createdBy: row.created_by, timeZone: row.time_zone } : null
  }

  /** The document's owners, in the order they became owners. */
  listOwners(id: string): Owner[] {
    const rows = this.db
      .prepare(
        `SELECT accounts.id, accounts.display_name
           FROM document_owners
           JOIN accounts ON accounts.id = document_owners.account_id
          WHERE document_owners.document_id = ?
          ORDER BY document_owners.granted_at, document_owners.rowid`,
      )
      .all(id) as { id: string; display_name: string }[]
    return rows.map((row) => ({ id: row.id, displayName: row.display_name }))
  }
}
