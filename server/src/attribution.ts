// Remembers who made each edit, so a version's changes can be shown by person.
//
// Yjs gives every character an ID made of two numbers: the client that typed
// it (each browser tab gets a random client number) and a counter, the clock,
// that the client increases with every character. A run of characters typed
// in one go has consecutive clocks, so "client 7, clocks 100-149" names fifty
// characters. The server sees which account each change arrives from, and
// records ranges like that: inserted by this account, or deleted by it.
//
// Typing produces many tiny changes, so ranges that continue the previous one
// are merged in memory and written to the database when the document is saved.
import { transaction, type Database } from './db.ts'

export interface EditRange {
  kind: 'insert' | 'delete'
  client: number
  clock: number
  length: number
  accountId: string
}

interface PendingRange extends EditRange {
  at: number
}

/** Finds who inserted or deleted a given character. */
export interface Authors {
  insertedBy(client: number, clock: number): string | null
  deletedBy(client: number, clock: number): string | null
}

interface Row {
  kind: 'insert' | 'delete'
  client: number
  clock: number
  length: number
  account_id: string | null
}

export class AttributionStore {
  private readonly db: Database
  private readonly pending = new Map<string, PendingRange[]>()

  constructor(db: Database) {
    this.db = db
  }

  record(docId: string, ranges: EditRange[]): void {
    let list = this.pending.get(docId)
    if (!list) {
      list = []
      this.pending.set(docId, list)
    }
    const now = Date.now()
    for (const range of ranges) {
      const last = list.at(-1)
      const continues =
        last &&
        last.kind === range.kind &&
        last.client === range.client &&
        last.accountId === range.accountId &&
        last.clock + last.length === range.clock
      if (continues) last.length += range.length
      else list.push({ ...range, at: now })
    }
  }

  /** Writes the document's pending ranges to the database. */
  flush(docId: string): void {
    const list = this.pending.get(docId)
    if (!list || list.length === 0) return
    this.pending.delete(docId)
    const insert = this.db.prepare(
      'INSERT INTO edits (document_id, kind, client, clock, length, account_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    try {
      transaction(this.db, () => {
        for (const r of list) insert.run(docId, r.kind, r.client, r.clock, r.length, r.accountId, r.at)
      })
    } catch (err) {
      console.error(`[attribution ${docId}] could not save edit authors:`, err)
    }
  }

  flushAll(): void {
    for (const docId of [...this.pending.keys()]) this.flush(docId)
  }

  /** Everything known about who edited the document, ready to look up. */
  authorsOf(docId: string): Authors {
    this.flush(docId)
    const rows = this.db
      .prepare('SELECT kind, client, clock, length, account_id FROM edits WHERE document_id = ? ORDER BY client, clock')
      .all(docId) as unknown as Row[]

    // Per kind and client, ranges sorted by clock, searched by halving.
    const index = { insert: new Map<number, Row[]>(), delete: new Map<number, Row[]>() }
    for (const row of rows) {
      const byClient = index[row.kind]
      const list = byClient.get(row.client) ?? []
      list.push(row)
      byClient.set(row.client, list)
    }
    const find = (kind: 'insert' | 'delete', client: number, clock: number): string | null => {
      const list = index[kind].get(client)
      if (!list) return null
      let low = 0
      let high = list.length - 1
      while (low <= high) {
        const mid = (low + high) >> 1
        const row = list[mid]
        if (clock < row.clock) high = mid - 1
        else if (clock >= row.clock + row.length) low = mid + 1
        else return row.account_id
      }
      return null
    }
    return {
      insertedBy: (client, clock) => find('insert', client, clock),
      deletedBy: (client, clock) => find('delete', client, clock),
    }
  }
}
