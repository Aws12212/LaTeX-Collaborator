// =============================================================================
// YOUR PART: the version history data layer.
//
// Each function says what it must do; server/test/versions.test.ts checks it
// and fails until it does. Run just those tests with:
//
//   npm test -w server -- versions
//
// The table is `versions`, created in server/src/db.ts (migration 2). Read it
// first: the comments explain every column, and the UNIQUE index at the end
// is what makes "one daily save per day" work.
//
// New SQL you will need here, beyond what you used in owners.ts:
//
//   Upsert, "insert, or update the row it would clash with":
//     INSERT INTO t (a, b, c) VALUES (?, ?, ?)
//     ON CONFLICT (a, b) DO UPDATE SET c = excluded.c
//   `excluded.c` means "the value of c from the row you tried to insert".
//   (a, b) must be a UNIQUE index or key; here, (document_id, day).
//
//   Ordering and skipping:
//     SELECT id FROM t WHERE ... ORDER BY x DESC LIMIT -1 OFFSET 7
//   ORDER BY x DESC sorts newest first; LIMIT -1 OFFSET 7 means "skip the
//   first 7, give me all the rest", i.e. everything older than the newest 7.
//
//   Deleting the rows another query finds:
//     DELETE FROM t WHERE id IN (SELECT id FROM t WHERE ...)
//
//   A boolean column: SQLite has none, so `pinned` holds 0 or 1. Turn it into
//   true/false in JavaScript with `row.pinned === 1`.
//
// What `.run(...)` gives back: an object with
//   lastInsertRowid  the id of the row an INSERT just added; wrap it in
//                    Number(...) to get a plain number
//   changes          how many rows were inserted, updated or deleted; 0 means
//                    the WHERE matched nothing
// =============================================================================
import { transaction, type Database } from './db.ts'

/** How many daily saves a document keeps. */
export const MAX_DAILY_SAVES = 7
/** How many checkpoints a document keeps. */
export const MAX_CHECKPOINTS = 20

/** A version as listed to people: everything except the saved state itself. */
export interface VersionSummary {
  id: number
  kind: 'daily' | 'checkpoint'
  /** Daily saves only: the day, 'YYYY-MM-DD'. Null for checkpoints. */
  day: string | null
  /** Checkpoints only: their name. Null for daily saves. */
  name: string | null
  /** Who saved a checkpoint: their account, or null for daily saves and saves the server made. */
  createdBy: { id: string; displayName: string } | null
  /** When it was saved, in milliseconds since 1970. */
  savedAt: number
  pinned: boolean
}

/**
 * Records the document's state as its daily save for `day`.
 *
 * - If there is already a daily save for this document and day, replace its
 *   state and saved_at (that is the upsert above).
 * - Then keep only the MAX_DAILY_SAVES newest daily saves of this document
 *   (newest = latest `day`) and delete the rest.
 *
 * Checkpoints are never touched. Do both steps in one transaction.
 */
export function saveDaily(db: Database, docId: string, day: string, state: Uint8Array, savedAt: number): void {
  transaction(db, () => {
    // Today's save, or a replacement for it if one already exists.
    db.prepare(
      `INSERT INTO versions (document_id, kind, day, saved_at, state)
       VALUES (?, 'daily', ?, ?, ?)
       ON CONFLICT (document_id, day) DO UPDATE SET state = excluded.state, saved_at = excluded.saved_at`,
    ).run(docId, day, savedAt, state)

    // Everything older than the newest MAX_DAILY_SAVES days goes.
    db.prepare(
      `DELETE FROM versions WHERE id IN (
         SELECT id FROM versions
          WHERE document_id = ? AND kind = 'daily'
          ORDER BY day DESC
          LIMIT -1 OFFSET ?
       )`,
    ).run(docId, MAX_DAILY_SAVES)
  })
}

/**
 * Saves a named checkpoint.
 *
 * If the document already has MAX_CHECKPOINTS checkpoints, the oldest one
 * that is NOT pinned (smallest saved_at) is deleted to make room, and its
 * name is returned as `removed`. If every one of them is pinned, nothing is
 * saved and 'all-pinned' is returned instead.
 *
 * Returns { id, removed }: the new checkpoint's id, and the removed
 * checkpoint's name or null if none was removed.
 */
export function addCheckpoint(
  db: Database,
  docId: string,
  name: string,
  createdBy: string | null,
  state: Uint8Array,
  savedAt: number,
): { id: number; removed: string | null } | 'all-pinned' {
  return transaction(db, () => {
    const { count } = db
      .prepare(`SELECT COUNT(*) AS count FROM versions WHERE document_id = ? AND kind = 'checkpoint'`)
      .get(docId) as { count: number }

    let removed: string | null = null
    if (count >= MAX_CHECKPOINTS) {
      // Make room by removing the oldest checkpoint nobody pinned.
      const oldest = db
        .prepare(
          `SELECT id, name FROM versions
            WHERE document_id = ? AND kind = 'checkpoint' AND pinned = 0
            ORDER BY saved_at, id
            LIMIT 1`,
        )
        .get(docId) as { id: number; name: string } | undefined
      if (!oldest) return 'all-pinned'
      db.prepare('DELETE FROM versions WHERE id = ?').run(oldest.id)
      removed = oldest.name
    }

    const result = db
      .prepare(
        `INSERT INTO versions (document_id, kind, name, created_by, saved_at, state)
         VALUES (?, 'checkpoint', ?, ?, ?, ?)`,
      )
      .run(docId, name, createdBy, savedAt, state)
    return { id: Number(result.lastInsertRowid), removed }
  })
}

/**
 * Every version of a document, newest first (largest saved_at first), without
 * their saved state. Include the creator's display name: join `accounts`, the
 * way DocumentStore.listOwners does in documents.ts. Use a LEFT JOIN, so
 * versions with no creator are still listed.
 */
export function listVersions(db: Database, docId: string): VersionSummary[] {
  const rows = db
    .prepare(
      `SELECT versions.id, versions.kind, versions.day, versions.name, versions.created_by,
              accounts.display_name, versions.saved_at, versions.pinned
         FROM versions
         LEFT JOIN accounts ON accounts.id = versions.created_by
        WHERE versions.document_id = ?
        ORDER BY versions.saved_at DESC, versions.id DESC`,
    )
    // `as unknown as`: TypeScript refuses a direct `as` here because it
    // cannot see that `kind` only ever holds 'daily' or 'checkpoint'. The
    // CHECK in the table guarantees it, so this tells TypeScript to trust us.
    .all(docId) as unknown as VersionRow[]

  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    day: row.day,
    name: row.name,
    createdBy:
      row.created_by !== null && row.display_name !== null
        ? { id: row.created_by, displayName: row.display_name }
        : null,
    savedAt: row.saved_at,
    pinned: row.pinned === 1,
  }))
}

/** One row of the query in listVersions, as SQLite returns it. */
interface VersionRow {
  id: number
  kind: 'daily' | 'checkpoint'
  day: string | null
  name: string | null
  created_by: string | null
  display_name: string | null
  saved_at: number
  pinned: number
}

/**
 * The saved state of version `versionId`, or null if there is none.
 *
 * Careful: only return it if the version belongs to `docId`. Version ids are
 * just numbers, so without that check anyone could restore some other
 * document's text into theirs by guessing a number.
 */
export function getVersionState(db: Database, docId: string, versionId: number): Uint8Array | null {
  const row = db
    .prepare('SELECT state FROM versions WHERE id = ? AND document_id = ?')
    .get(versionId, docId) as { state: Uint8Array } | undefined
  return row ? row.state : null
}

/**
 * Pins or unpins a checkpoint of `docId`. Pinned checkpoints are never removed
 * automatically. Returns false, changing nothing, if there is no such
 * checkpoint in this document (daily saves cannot be pinned).
 */
export function setPinned(db: Database, docId: string, versionId: number, pinned: boolean): boolean {
  const result = db
    .prepare(`UPDATE versions SET pinned = ? WHERE id = ? AND document_id = ? AND kind = 'checkpoint'`)
    .run(pinned ? 1 : 0, versionId, docId)
  return result.changes > 0
}

/**
 * Deletes a checkpoint of `docId`. Returns false if there is no such
 * checkpoint in this document (daily saves cannot be deleted by hand).
 */
export function deleteCheckpoint(db: Database, docId: string, versionId: number): boolean {
  const result = db
    .prepare(`DELETE FROM versions WHERE id = ? AND document_id = ? AND kind = 'checkpoint'`)
    .run(versionId, docId)
  return result.changes > 0
}
