// "What changed" between two saved versions, and who changed it.
//
// A text diff would only compare the words. Here the comparison uses Yjs's
// character IDs instead: every character keeps the same ID for as long as it
// exists, so a character in both versions is unchanged, one only in the newer
// version was added, and one only in the older version was removed. Each ID
// is then looked up in the edit log (attribution.ts) to find who typed it, or
// who deleted it. This is exact even when two people edit the same line.
import * as Y from 'yjs'
import { fileKind, FILES_KEY, isValidPath } from '../../shared/project.ts'
import type { Authors } from './attribution.ts'

export type Segment =
  | { type: 'same'; text: string }
  | { type: 'added' | 'removed'; text: string; author: string | null }
  /** Unchanged lines left out of the view, to keep it short. */
  | { type: 'skip'; lines: number }

export interface FileChanges {
  path: string
  status: 'added' | 'removed' | 'changed'
  segments: Segment[]
  added: number
  removed: number
}

export interface Changes {
  files: FileChanges[]
  /** Characters added and removed per account (null: not known). */
  byAuthor: Map<string | null, { added: number; removed: number }>
}

/** Unchanged lines kept on each side of a change. */
const CONTEXT_LINES = 2

interface Char {
  key: string
  client: number
  clock: number
  ch: string
}

/** The text's characters in order, each with its Yjs ID. */
function charsOf(text: Y.Text | null): Char[] {
  const chars: Char[] = []
  let item = text?._start ?? null
  while (item) {
    if (!item.deleted && item.content instanceof Y.ContentString) {
      const { client, clock } = item.id
      const str = item.content.str
      for (let i = 0; i < str.length; i++) {
        chars.push({ key: `${client}:${clock + i}`, client, clock: clock + i, ch: str[i] })
      }
    }
    item = item.right
  }
  return chars
}

function textFiles(state: Uint8Array | null): { doc: Y.Doc; files: Map<string, Y.Text> } {
  const doc = new Y.Doc()
  if (state) Y.applyUpdate(doc, state)
  const files = new Map<string, Y.Text>()
  doc.getMap<unknown>(FILES_KEY).forEach((value, path) => {
    if (value instanceof Y.Text && isValidPath(path) && fileKind(path) === 'text') files.set(path, value)
  })
  return { doc, files }
}

/** Joins neighbouring characters of the same kind and author into segments. */
function toSegments(parts: { type: Segment['type']; ch: string; author: string | null }[]): Segment[] {
  const segments: Segment[] = []
  for (const part of parts) {
    const last = segments.at(-1)
    if (last && last.type === part.type && last.type !== 'skip' && (last.type === 'same' || last.author === part.author)) {
      last.text += part.ch
    } else if (part.type === 'same') {
      segments.push({ type: 'same', text: part.ch })
    } else if (part.type !== 'skip') {
      segments.push({ type: part.type, text: part.ch, author: part.author })
    }
  }
  return segments
}

/** Shortens long unchanged stretches to a few lines around each change. */
function withContext(segments: Segment[]): Segment[] {
  const result: Segment[] = []
  segments.forEach((segment, index) => {
    if (segment.type !== 'same') {
      result.push(segment)
      return
    }
    const lines = segment.text.split('\n')
    // After a change: the rest of its line, plus a few lines. Before a change:
    // a few lines, plus the start of its line. At the very start or end of the
    // file there is no change, so nothing needs keeping there.
    const headCount = index > 0 ? CONTEXT_LINES + 1 : 0
    const tailCount = index < segments.length - 1 ? CONTEXT_LINES + 1 : 0
    const skipped = lines.length - headCount - tailCount
    if (skipped < 2) {
      result.push(segment) // hiding a single line would save nothing
      return
    }
    // Every piece holds whole lines with their line breaks, so the skip
    // marker sits between complete lines.
    if (headCount > 0) result.push({ type: 'same', text: lines.slice(0, headCount).join('\n') + '\n' })
    result.push({ type: 'skip', lines: skipped })
    if (tailCount > 0) result.push({ type: 'same', text: lines.slice(lines.length - tailCount).join('\n') })
  })
  return result
}

/** Compares two saved states (`before` null for "nothing yet") of a document. */
export function diffVersions(before: Uint8Array | null, after: Uint8Array, authors: Authors): Changes {
  const older = textFiles(before)
  const newer = textFiles(after)
  const byAuthor = new Map<string | null, { added: number; removed: number }>()
  const count = (author: string | null, kind: 'added' | 'removed') => {
    const totals = byAuthor.get(author) ?? { added: 0, removed: 0 }
    totals[kind]++
    byAuthor.set(author, totals)
  }

  const files: FileChanges[] = []
  const paths = [...new Set([...older.files.keys(), ...newer.files.keys()])].sort()
  for (const path of paths) {
    const oldText = older.files.get(path) ?? null
    const newText = newer.files.get(path) ?? null
    // A file deleted and re-created under the same name is a different shared
    // text: compare it as "all removed, all added".
    const oldId = oldText?._item?.id
    const newId = newText?._item?.id
    const sameFile = !!oldId && !!newId && oldId.client === newId.client && oldId.clock === newId.clock

    const oldChars = charsOf(oldText)
    const newChars = charsOf(newText)
    const oldKeys = new Set(sameFile ? oldChars.map((c) => c.key) : [])
    const newKeys = new Set(sameFile ? newChars.map((c) => c.key) : [])

    // Who removed a whole file: whoever deleted its entry in the file list.
    const fileRemovedBy = oldText && !sameFile && oldId ? authors.deletedBy(oldId.client, oldId.clock) : null

    // Unchanged characters appear in the same order in both versions, so one
    // pass through each, side by side, lines everything up.
    const parts: { type: 'same' | 'added' | 'removed'; ch: string; author: string | null }[] = []
    let i = 0
    let j = 0
    while (i < oldChars.length || j < newChars.length) {
      const o = oldChars[i]
      const n = newChars[j]
      if (o && n && o.key === n.key) {
        parts.push({ type: 'same', ch: n.ch, author: null })
        i++
        j++
      } else if (o && !newKeys.has(o.key)) {
        const author = sameFile ? authors.deletedBy(o.client, o.clock) : fileRemovedBy
        parts.push({ type: 'removed', ch: o.ch, author })
        count(author, 'removed')
        i++
      } else if (n) {
        const author = authors.insertedBy(n.client, n.clock)
        parts.push({ type: 'added', ch: n.ch, author })
        count(author, 'added')
        j++
      } else {
        i++ // cannot happen: an old character kept in the new version must come up as `n`
      }
    }

    const added = parts.filter((p) => p.type === 'added').length
    const removed = parts.filter((p) => p.type === 'removed').length
    if (added === 0 && removed === 0) continue
    files.push({
      path,
      status: !oldText ? 'added' : !newer.files.has(path) ? 'removed' : 'changed',
      segments: withContext(toSegments(parts)),
      added,
      removed,
    })
  }

  older.doc.destroy()
  newer.doc.destroy()
  return { files, byAuthor }
}
