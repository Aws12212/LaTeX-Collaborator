// Feeds daily saves into the version history as documents change.
//
// Every time the server saves a document, today's daily save should hold that
// latest state. Writing the whole document into the database on every pause in
// typing would be wasteful, so this writes at most once per interval per
// document, and always writes the latest pending state when a document is
// closed or the server shuts down, so the last work of the day is never lost.
import type { Database } from './db.ts'
import type { DocumentStore } from './documents.ts'
import { saveDaily } from './versions.ts'

/** The date at moment `ms` in `timeZone`, as 'YYYY-MM-DD'. */
export function dayIn(timeZone: string, ms: number): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(ms)
  const part = (type: string) => parts.find((p) => p.type === type)!.value
  return `${part('year')}-${part('month')}-${part('day')}`
}

export class DailySaver {
  private readonly db: Database
  private readonly documents: DocumentStore
  private readonly intervalMs: number
  private readonly pending = new Map<string, Uint8Array>()
  private readonly lastWritten = new Map<string, number>()
  private readonly timers = new Map<string, NodeJS.Timeout>()

  constructor(db: Database, documents: DocumentStore, intervalMs = 60_000) {
    this.db = db
    this.documents = documents
    this.intervalMs = intervalMs
  }

  /** Notes the document's latest saved state; written now or soon. */
  record(docId: string, state: Uint8Array): void {
    // Only documents with owners (and so a time zone) have history.
    if (!this.documents.get(docId)) return
    this.pending.set(docId, state)
    const sinceLast = Date.now() - (this.lastWritten.get(docId) ?? -Infinity)
    if (sinceLast >= this.intervalMs) {
      this.flush(docId)
    } else if (!this.timers.has(docId)) {
      this.timers.set(
        docId,
        setTimeout(() => this.flush(docId), this.intervalMs - sinceLast),
      )
    }
  }

  /** Writes the document's pending state, if any, now. */
  flush(docId: string): void {
    clearTimeout(this.timers.get(docId))
    this.timers.delete(docId)
    const state = this.pending.get(docId)
    if (!state) return
    this.pending.delete(docId)
    const document = this.documents.get(docId)
    if (!document) return
    const now = Date.now()
    try {
      saveDaily(this.db, docId, dayIn(document.timeZone, now), state, now)
      this.lastWritten.set(docId, now)
    } catch (err) {
      console.error(`[history ${docId}] daily save failed:`, err)
    }
  }

  flushAll(): void {
    for (const docId of [...this.pending.keys()]) this.flush(docId)
  }
}
