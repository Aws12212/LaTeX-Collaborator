// Who may open a document.
//
// A document is open to anyone with its link, except:
//   - people an owner removed ("blocked"), who cannot open it again until an
//     owner lets them back in;
//   - when an owner locks it: then only its members can open it. Members are
//     everyone who has opened it before, plus anyone an owner lets in by ID.
// Removing one account alone would not stop a determined person, who can make
// a new guest account; locking is what stops that.
//
// Owners can always open their documents, and can never be removed (take
// away their ownership first). Documents from before accounts existed have no
// record, no owners and no members, and stay open to everyone.
import { transaction, type Database } from './db.ts'
import { isOwner } from './owners.ts'

export type Access = 'open' | 'removed' | 'locked'

export interface Member {
  id: string
  displayName: string
  isOwner: boolean
  joinedAt: number
  /** When they last opened the document; null if they never have. */
  lastSeenAt: number | null
  blocked: boolean
}

function documentRow(db: Database, docId: string): { locked: number } | undefined {
  return db.prepare('SELECT locked FROM documents WHERE id = ?').get(docId) as { locked: number } | undefined
}

/** Whether `accountId` (null: nobody signed in) may open document `docId`. */
export function accessOf(db: Database, docId: string, accountId: string | null): Access {
  const document = documentRow(db, docId)
  if (!document) return 'open' // an old document without owners
  if (accountId !== null && isOwner(db, docId, accountId)) return 'open'
  const member =
    accountId === null
      ? undefined
      : (db
          .prepare('SELECT blocked_at FROM document_members WHERE document_id = ? AND account_id = ?')
          .get(docId, accountId) as { blocked_at: number | null } | undefined)
  if (member && member.blocked_at !== null) return 'removed'
  if (document.locked && !member) return 'locked'
  return 'open'
}

export function isLocked(db: Database, docId: string): boolean {
  return Boolean(documentRow(db, docId)?.locked)
}

export function setLocked(db: Database, docId: string, locked: boolean): void {
  db.prepare('UPDATE documents SET locked = ? WHERE id = ?').run(locked ? 1 : 0, docId)
}

/** Records that someone opened the document, making them a member. */
export function recordVisit(db: Database, docId: string, accountId: string, now = Date.now()): void {
  if (!documentRow(db, docId)) return
  db.prepare(
    `INSERT INTO document_members (document_id, account_id, joined_at, last_seen_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (document_id, account_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
  ).run(docId, accountId, now, now)
}

/** Lets someone in: makes them a member, and lifts a removal. */
export function letIn(db: Database, docId: string, accountId: string, now = Date.now()): void {
  db.prepare(
    `INSERT INTO document_members (document_id, account_id, joined_at) VALUES (?, ?, ?)
     ON CONFLICT (document_id, account_id) DO UPDATE SET blocked_at = NULL, blocked_by = NULL`,
  ).run(docId, accountId, now)
}

/**
 * Removes someone: they cannot open the document until let back in.
 * Returns 'owner' (and changes nothing) if they are an owner.
 */
export function block(db: Database, docId: string, accountId: string, by: string, now = Date.now()): 'blocked' | 'owner' {
  return transaction(db, () => {
    if (isOwner(db, docId, accountId)) return 'owner'
    db.prepare(
      `INSERT INTO document_members (document_id, account_id, joined_at, blocked_at, blocked_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (document_id, account_id) DO UPDATE SET blocked_at = excluded.blocked_at, blocked_by = excluded.blocked_by`,
    ).run(docId, accountId, now, now, by)
    return 'blocked'
  })
}

/** Everyone who has joined, and every owner: owners first, then most recently seen. */
export function listMembers(db: Database, docId: string): Member[] {
  const rows = db
    .prepare(
      `SELECT accounts.id, accounts.display_name,
              owners.account_id IS NOT NULL AS is_owner,
              COALESCE(members.joined_at, 0) AS joined_at,
              members.last_seen_at, members.blocked_at
         FROM accounts
         LEFT JOIN document_members AS members
                ON members.account_id = accounts.id AND members.document_id = ?
         LEFT JOIN document_owners AS owners
                ON owners.account_id = accounts.id AND owners.document_id = ?
        WHERE members.account_id IS NOT NULL OR owners.account_id IS NOT NULL
        ORDER BY is_owner DESC, members.blocked_at IS NOT NULL, members.last_seen_at DESC, accounts.display_name`,
    )
    .all(docId, docId) as {
    id: string
    display_name: string
    is_owner: number
    joined_at: number
    last_seen_at: number | null
    blocked_at: number | null
  }[]
  return rows.map((row) => ({
    id: row.id,
    displayName: row.display_name,
    isOwner: Boolean(row.is_owner),
    joinedAt: row.joined_at,
    lastSeenAt: row.last_seen_at,
    blocked: row.blocked_at !== null,
  }))
}
