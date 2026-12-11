// One Room per document: the server's copy of the CRDT, the presence
// ("awareness") state, and the set of connected sockets.
//
// Wire protocol (same framing the y-websocket client speaks):
//   [varuint messageType][payload]
//   0 = sync       (state-vector exchange, then incremental updates)
//   1 = awareness  (cursors, names; ephemeral, never persisted)
//   3 = query awareness
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import type { RawData, WebSocket } from 'ws'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as syncProtocol from 'y-protocols/sync'
import * as Y from 'yjs'
import type { EditRange } from './attribution.ts'
import {
  ASSETS_KEY,
  type AssetInfo,
  fileKind,
  FILES_KEY,
  isValidPath,
  MAIN_FILE,
  MAX_FILES,
  MAX_TEXT_BYTES,
  META_KEY,
} from '../../shared/project.ts'

const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1
const MESSAGE_QUERY_AWARENESS = 3

/** Where the single-file version of the app kept a document's text. */
const LEGACY_TEXT_KEY = 'main'

interface AwarenessChange {
  added: number[]
  updated: number[]
  removed: number[]
}

function toUint8Array(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return data
}

/**
 * Changes `text` to read `wanted`, touching only the part that differs, so
 * collaborators' cursors outside that part stay where they are.
 */
function replaceText(text: Y.Text, wanted: string): void {
  const current = text.toString()
  if (current === wanted) return
  let start = 0
  while (start < current.length && start < wanted.length && current[start] === wanted[start]) start++
  let endCurrent = current.length
  let endWanted = wanted.length
  while (endCurrent > start && endWanted > start && current[endCurrent - 1] === wanted[endWanted - 1]) {
    endCurrent--
    endWanted--
  }
  if (endCurrent > start) text.delete(start, endCurrent - start)
  if (endWanted > start) text.insert(start, wanted.slice(start, endWanted))
}

/**
 * The origin of a change the server makes itself on someone's behalf, such
 * as a restore, so it is attributed to them.
 */
/**
 * Whether a presence (awareness) update only ever names `accountId` as the
 * user. Its format, from y-protocols: a count, then for each client its ID,
 * a clock and its state as JSON (`null` when the client leaves).
 */
export function claimsOnlyAccount(update: Uint8Array, accountId: string | null): boolean {
  try {
    const decoder = decoding.createDecoder(update)
    const count = decoding.readVarUint(decoder)
    for (let i = 0; i < count; i++) {
      decoding.readVarUint(decoder) // client ID
      decoding.readVarUint(decoder) // clock
      const state = JSON.parse(decoding.readVarString(decoder)) as { user?: { accountId?: unknown } } | null
      const claimed = state?.user?.accountId
      if (claimed !== undefined && claimed !== null && claimed !== accountId) return false
    }
    return true
  } catch {
    return false // not a well-formed update
  }
}

export class OnBehalfOf {
  readonly accountId: string

  constructor(accountId: string) {
    this.accountId = accountId
  }
}

export class Room {
  readonly id: string
  readonly doc: Y.Doc
  readonly awareness: awarenessProtocol.Awareness
  /** Set once the room has been evicted; a closed room must not accept sockets. */
  closed = false

  // Each socket maps to the awareness client ids it introduced, so we can
  // remove that user's cursor when the socket drops.
  private readonly conns = new Map<WebSocket, Set<number>>()
  // Which account each socket belongs to (null if it had no valid cookie).
  private readonly accounts = new Map<WebSocket, string | null>()
  private readonly changeListeners = new Set<() => void>()
  private readonly emptyListeners = new Set<() => void>()
  private readonly editListeners = new Set<(edits: EditRange[]) => void>()

  constructor(id: string, savedState?: Uint8Array | null) {
    this.id = id
    this.doc = new Y.Doc()
    if (savedState) Y.applyUpdate(this.doc, savedState)

    this.awareness = new awarenessProtocol.Awareness(this.doc)
    this.awareness.setLocalState(null) // the server is not a participant

    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      const encoder = encoding.createEncoder()
      encoding.writeVarUint(encoder, MESSAGE_SYNC)
      syncProtocol.writeUpdate(encoder, update)
      // The sender already has this update, so skip it.
      this.broadcast(encoding.toUint8Array(encoder), origin)
      for (const listener of this.changeListeners) listener()
    })

    // After every change, work out who made it and which characters it added
    // or removed, for the version history's "What changed" view.
    this.doc.on('afterTransaction', (tr: Y.Transaction) => {
      if (this.editListeners.size === 0) return
      const accountId =
        tr.origin instanceof OnBehalfOf ? tr.origin.accountId : (this.accounts.get(tr.origin as WebSocket) ?? null)
      if (!accountId) return // nobody we know: the server itself, or no account

      const edits: EditRange[] = []
      // Characters added: each client's clock moved on by the number it added.
      for (const [client, after] of tr.afterState) {
        const before = tr.beforeState.get(client) ?? 0
        if (after > before) edits.push({ kind: 'insert', client, clock: before, length: after - before, accountId })
      }
      // Characters removed: the transaction's delete set lists their IDs.
      for (const [client, deletions] of tr.deleteSet.clients) {
        for (const { clock, len } of deletions) edits.push({ kind: 'delete', client, clock, length: len, accountId })
      }
      if (edits.length > 0) for (const listener of this.editListeners) listener(edits)
    })

    this.awareness.on('update', ({ added, updated, removed }: AwarenessChange, origin: unknown) => {
      const controlled = this.conns.get(origin as WebSocket)
      if (controlled) {
        for (const clientId of added) controlled.add(clientId)
        for (const clientId of removed) controlled.delete(clientId)
      }
      const changed = [...added, ...updated, ...removed]
      const encoder = encoding.createEncoder()
      encoding.writeVarUint(encoder, MESSAGE_AWARENESS)
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed),
      )
      this.broadcast(encoding.toUint8Array(encoder))
    })
  }

  get size(): number {
    return this.conns.size
  }

  /**
   * The project's text files as plain strings, for compiling.
   *
   * The map's keys are written by browsers, so they are untrusted: anything
   * that is not a valid project path is ignored here and never reaches disk.
   */
  textFiles(): Map<string, string> {
    const files = new Map<string, string>()
    const seen = new Set<string>()
    this.doc.getMap<unknown>(FILES_KEY).forEach((value, path) => {
      if (files.size >= MAX_FILES || !(value instanceof Y.Text)) return
      if (!isValidPath(path) || fileKind(path) !== 'text') return
      // Two names differing only by case would be one file on Windows/macOS.
      if (seen.has(path.toLowerCase())) return
      if (value.length > MAX_TEXT_BYTES) return
      seen.add(path.toLowerCase())
      files.set(path, value.toString())
    })
    return files
  }

  /** Creates or replaces a text file. */
  setTextFile(path: string, content: string): void {
    this.doc.getMap<Y.Text>(FILES_KEY).set(path, new Y.Text(content))
  }

  /** Records an uploaded figure so every client's file list shows it. */
  setAsset(path: string, info: AssetInfo): void {
    this.doc.getMap<AssetInfo>(ASSETS_KEY).set(path, info)
  }

  deleteAsset(path: string): void {
    this.doc.getMap<AssetInfo>(ASSETS_KEY).delete(path)
  }

  /**
   * Makes the text files match an earlier saved state.
   *
   * This is an edit going forward, not a rewind: loading the old state into
   * the document would not work, because every browser still holds the newer
   * edits and merging would bring them straight back. Instead the current
   * files are changed to the old contents, and that change syncs to everyone
   * like any other edit. Uploaded figures are not part of it.
   */
  restoreTextFiles(savedState: Uint8Array, accountId?: string): void {
    const old = new Y.Doc()
    try {
      Y.applyUpdate(old, savedState)
      const oldFiles = old.getMap<unknown>(FILES_KEY)
      const live = this.doc.getMap<unknown>(FILES_KEY)
      const origin = accountId ? new OnBehalfOf(accountId) : null
      this.doc.transact(() => {
        for (const path of [...live.keys()]) {
          if (!(oldFiles.get(path) instanceof Y.Text)) live.delete(path)
        }
        oldFiles.forEach((value, path) => {
          if (!(value instanceof Y.Text)) return
          const current = live.get(path)
          if (current instanceof Y.Text) replaceText(current, value.toString())
          else live.set(path, new Y.Text(value.toString()))
        })
      }, origin)
    } finally {
      old.destroy()
    }
  }

  /** Tells every connected browser to fetch the owners and settings again. */
  signalInfoChanged(): void {
    this.doc.getMap<number>(META_KEY).set('infoVersion', Date.now())
  }

  /**
   * Documents saved by the single-file version kept their text in one
   * top-level Y.Text. Move it to main.tex so it opens in the multi-file app.
   */
  migrateLegacyText(): void {
    const legacy = this.doc.getText(LEGACY_TEXT_KEY)
    if (legacy.length === 0 || this.doc.getMap(FILES_KEY).has(MAIN_FILE)) return
    this.doc.transact(() => {
      this.setTextFile(MAIN_FILE, legacy.toString())
      legacy.delete(0, legacy.length)
    })
  }

  /** Full document state, suitable for persisting and for `new Room(id, state)`. */
  encodeState(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc)
  }

  onChange(listener: () => void): void {
    this.changeListeners.add(listener)
  }

  onEmpty(listener: () => void): void {
    this.emptyListeners.add(listener)
  }

  /** Calls `listener` with the characters each change added or removed, and by whom. */
  onEdits(listener: (edits: EditRange[]) => void): void {
    this.editListeners.add(listener)
  }

  /** `accountId`: who the socket belongs to, for attributing their edits. */
  connect(ws: WebSocket, accountId: string | null = null): void {
    if (this.closed) throw new Error(`room ${this.id} is closed`)
    this.conns.set(ws, new Set())
    this.accounts.set(ws, accountId)

    ws.on('message', (data) => {
      try {
        this.handleMessage(ws, toUint8Array(data))
      } catch (err) {
        // A malformed frame means a broken or hostile client: drop it.
        console.warn(`[room ${this.id}] bad message, closing socket:`, err)
        this.disconnect(ws)
      }
    })
    ws.on('close', () => this.disconnect(ws))
    ws.on('error', () => this.disconnect(ws))

    // Sync step 1: tell the client what we have; it replies with what we lack,
    // and sends its own step 1 so we can do the same for it.
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, MESSAGE_SYNC)
    syncProtocol.writeSyncStep1(encoder, this.doc)
    this.send(ws, encoding.toUint8Array(encoder))

    const states = this.awareness.getStates()
    if (states.size > 0) {
      const awarenessEncoder = encoding.createEncoder()
      encoding.writeVarUint(awarenessEncoder, MESSAGE_AWARENESS)
      encoding.writeVarUint8Array(
        awarenessEncoder,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()]),
      )
      this.send(ws, encoding.toUint8Array(awarenessEncoder))
    }
  }

  /**
   * Disconnects every socket of one account, telling the browser why with a
   * close code. Returns how many were closed.
   */
  kick(accountId: string, code: number, reason: string): number {
    const sockets = [...this.accounts].filter(([, account]) => account === accountId).map(([ws]) => ws)
    for (const ws of sockets) {
      ws.close(code, reason) // first, so the browser receives the code
      this.disconnect(ws)
    }
    return sockets.length
  }

  /** Drops every socket and releases the document. */
  close(): void {
    this.closed = true
    for (const ws of [...this.conns.keys()]) this.disconnect(ws)
    this.changeListeners.clear()
    this.emptyListeners.clear()
    this.editListeners.clear()
    this.awareness.destroy()
    this.doc.destroy()
  }

  private handleMessage(ws: WebSocket, message: Uint8Array): void {
    const decoder = decoding.createDecoder(message)
    const messageType = decoding.readVarUint(decoder)
    switch (messageType) {
      case MESSAGE_SYNC: {
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, MESSAGE_SYNC)
        // Applies the client's step 2 / update to our doc (with `ws` as the
        // transaction origin) or writes our reply to its step 1.
        syncProtocol.readSyncMessage(decoder, encoder, this.doc, ws)
        // Length 1 means only the message type was written, i.e. no reply.
        if (encoding.length(encoder) > 1) this.send(ws, encoding.toUint8Array(encoder))
        break
      }
      case MESSAGE_AWARENESS: {
        const update = decoding.readVarUint8Array(decoder)
        // Presence says who each person is, and owners pick whom to remove
        // from it, so nobody may claim to be a different account.
        if (!claimsOnlyAccount(update, this.accounts.get(ws) ?? null)) {
          console.warn(`[room ${this.id}] presence claimed another account; ignored`)
          break
        }
        awarenessProtocol.applyAwarenessUpdate(this.awareness, update, ws)
        break
      }
      case MESSAGE_QUERY_AWARENESS: {
        const encoder = encoding.createEncoder()
        encoding.writeVarUint(encoder, MESSAGE_AWARENESS)
        encoding.writeVarUint8Array(
          encoder,
          awarenessProtocol.encodeAwarenessUpdate(this.awareness, [
            ...this.awareness.getStates().keys(),
          ]),
        )
        this.send(ws, encoding.toUint8Array(encoder))
        break
      }
      default:
        throw new Error(`unknown message type ${messageType}`)
    }
  }

  private send(ws: WebSocket, message: Uint8Array): void {
    if (ws.readyState !== ws.OPEN) return
    ws.send(message, { binary: true }, (err) => {
      if (err) this.disconnect(ws)
    })
  }

  private broadcast(message: Uint8Array, except?: unknown): void {
    for (const ws of this.conns.keys()) {
      if (ws !== except) this.send(ws, message)
    }
  }

  private disconnect(ws: WebSocket): void {
    const controlled = this.conns.get(ws)
    if (!controlled) return // already disconnected
    this.conns.delete(ws)
    this.accounts.delete(ws)
    if (!this.closed) {
      awarenessProtocol.removeAwarenessStates(this.awareness, [...controlled], null)
    }
    ws.close()
    if (this.conns.size === 0) {
      for (const listener of this.emptyListeners) listener()
    }
  }
}
