// =============================================================================
// YOUR PART: owners and owner-only settings.
//
// Everything in this file is yours to write. Each function says what it must
// do; the tests in server/test/owners.test.ts check it and fail until it does.
// Run just those tests with:
//
//   npm test -w server -- owners
//
// Useful pieces already in place:
//   - The tables (server/src/db.ts): `documents` and `document_owners`.
//   - Running SQL: db.prepare('SELECT ... WHERE x = ?').get(value) returns
//     one row (or undefined), .all(...) returns every row, .run(...) changes
//     data. Always pass values as `?` parameters, never by building the SQL
//     string yourself: that is how SQL injection happens.
//   - transaction(db, () => { ... }) from ./db.ts makes several steps all
//     happen or none happen.
//   - DocumentStore.get(id) and .listOwners(id), AccountStore.get(id),
//     isValidTimeZone(value) from ./documents.ts.
//   - HttpError from ./http.ts: `throw new HttpError(403, 'message')` from a
//     handler answers with that status and message.
// =============================================================================
import type { Account, AccountStore } from './accounts.ts'
import { transaction, type Database } from './db.ts'
import { type DocumentStore, isValidTimeZone } from './documents.ts'
import { HttpError, type RouteResult } from './http.ts'

// --- The data layer ----------------------------------------------------------

/** True if `accountId` is one of the owners of document `docId`. */

export function isOwner(db: Database, docId: string, accountId: string): boolean {
  const row = db.prepare('SELECT 1 FROM document_owners WHERE document_id = ? AND account_id = ?').get(docId, accountId)
  return row !== undefined
}

export function addOwner(db: Database, docId: string, accountId: string, grantedBy: string): void {
  db.prepare('INSERT OR IGNORE INTO document_owners (document_id, account_id, granted_by) VALUES (?, ?, ?)').run(docId, accountId, grantedBy)
}

/**
 * Removes `accountId` from the owners of `docId`.
 *
 * Returns:
 *   'removed'      when they were an owner and no longer are
 *   'not-an-owner' when they were not an owner to begin with
 *   'last-owner'   when they are the only owner: a document must always keep
 *                  at least one, so nothing is removed
 */
export function removeOwner(
  db: Database,
  docId: string,
  accountId: string,
): 'removed' | 'not-an-owner' | 'last-owner' {
  return transaction(db, () => {
    if (!isOwner(db, docId, accountId)) {
      return 'not-an-owner'
    }
    const row = db.prepare('SELECT COUNT(*) AS count FROM document_owners WHERE document_id = ?').get(docId) as { count: number }
    if (row.count <= 1) {
      return 'last-owner'
    }
    db.prepare('DELETE FROM document_owners WHERE document_id = ? AND account_id = ?').run(docId, accountId)
    return 'removed'
  })
}


/** Saves a new time zone for `docId`. The caller has already checked it is valid. */
export function setTimeZone(db: Database, docId: string, timeZone: string): void {
  db.prepare('UPDATE documents SET time_zone = ? WHERE id = ?').run(timeZone, docId)
}


// --- The HTTP endpoints ------------------------------------------------------

/** What every endpoint below is given. */
export interface OwnerRouteContext {
  db: Database
  accounts: AccountStore
  documents: DocumentStore
  /** The signed-in account making the request, or null if there is none. */
  caller: Account | null
  /** Reads the request's JSON body (an empty body reads as `{}`). */
  readJson(): Promise<unknown>
  /**
   * Tells every browser with this document open to fetch its owners and
   * settings again. Call it after any change, so everyone sees it at once.
   */
  notifyChanged(): Promise<void>
}

/*
 * Every endpoint starts with the same three checks, in this order:
 *   401 if there is no caller (not signed in)
 *   404 if the document has no record (DocumentStore.get returns null)
 *   403 if the caller is not one of its owners
 * Think about why the order matters, and consider one helper all three use.
 */

/**
 * The three checks every endpoint starts with. Throws (which ends the
 * request with that status) unless the caller is signed in and owns the
 * document; otherwise returns the caller.
 */
function requireOwner(ctx: OwnerRouteContext, docId: string): Account {
  if (ctx.caller === null) {
    throw new HttpError(401, 'You need an account to do that')
  }
  if (ctx.documents.get(docId) === null) {
    throw new HttpError(404, 'This document has no owners')
  }
  if (!isOwner(ctx.db, docId, ctx.caller.id)) {
    throw new HttpError(403, 'Only owners can do that')
  }
  return ctx.caller
}

/**
 * POST /api/docs/:docId/owners   body: { "accountId": "..." }
 *
 * Makes another account an owner.
 *   400 if accountId is missing, not a string, or no such account exists
 *   200 { owners: [...] } on success, the list from DocumentStore.listOwners
 */
export async function handleAddOwner(ctx: OwnerRouteContext, docId: string): Promise<RouteResult> {
  const caller = requireOwner(ctx, docId)

  const body = (await ctx.readJson()) as { accountId?: unknown }
  if (typeof body.accountId !== 'string' || ctx.accounts.get(body.accountId) === null) {
    throw new HttpError(400, 'There is no account with that ID')
  }

  addOwner(ctx.db, docId, body.accountId, caller.id)
  await ctx.notifyChanged()
  return { status: 200, body: { owners: ctx.documents.listOwners(docId) } }
}

/**
 * DELETE /api/docs/:docId/owners/:accountId
 *
 * Removes an owner. Owners may remove themselves, as long as another owner
 * remains.
 *   404 if that account is not an owner
 *   409 if it is the last owner
 *   200 { owners: [...] } on success
 */
export async function handleRemoveOwner(
  ctx: OwnerRouteContext,
  docId: string,
  accountId: string,
): Promise<RouteResult> {
  requireOwner(ctx, docId)

  const result = removeOwner(ctx.db, docId, accountId)
  if (result === 'not-an-owner') {
    throw new HttpError(404, 'That account is not an owner')
  }
  if (result === 'last-owner') {
    throw new HttpError(409, 'A document must keep at least one owner')
  }

  await ctx.notifyChanged()
  return { status: 200, body: { owners: ctx.documents.listOwners(docId) } }
}

/**
 * PATCH /api/docs/:docId/settings   body: { "timeZone": "America/Toronto" }
 *
 * Changes the document's settings. For now the only setting is the time zone.
 *   400 if timeZone is not a valid time zone
 *   200 { timeZone: "..." } on success
 */
export async function handleUpdateSettings(ctx: OwnerRouteContext, docId: string): Promise<RouteResult> {
  requireOwner(ctx, docId)

  const body = (await ctx.readJson()) as { timeZone?: unknown }
  if (!isValidTimeZone(body.timeZone)) {
    throw new HttpError(400, 'That is not a time zone this server knows')
  }

  setTimeZone(ctx.db, docId, body.timeZone)
  await ctx.notifyChanged()
  return { status: 200, body: { timeZone: body.timeZone } }
}
