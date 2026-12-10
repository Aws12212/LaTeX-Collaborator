// =============================================================================
// The specification for YOUR PART, server/src/versions.ts. These tests fail
// until you implement it. Read a failing test to see exactly what is expected.
//
//   npm test -w server -- versions
// =============================================================================
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AccountStore } from '../src/accounts.ts'
import { type Database, openDatabase } from '../src/db.ts'
import { DocumentStore } from '../src/documents.ts'
import {
  addCheckpoint,
  deleteCheckpoint,
  getVersionState,
  listVersions,
  MAX_CHECKPOINTS,
  MAX_DAILY_SAVES,
  saveDaily,
  setPinned,
} from '../src/versions.ts'

describe('the version history data layer', () => {
  let db: Database
  let alice: string
  let doc: string
  let otherDoc: string
  /** A fake saved state; real ones are Yjs updates, but any bytes will do. */
  const state = (...bytes: number[]) => new Uint8Array(bytes)
  /** A day in December 2026, e.g. day(5) is '2026-12-05'. */
  const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}`

  beforeEach(() => {
    db = openDatabase(':memory:')
    const accounts = new AccountStore(db)
    const documents = new DocumentStore(db)
    alice = accounts.create('Alice').account.id
    doc = documents.create(alice, 'UTC').id
    otherDoc = documents.create(alice, 'UTC').id
  })

  afterEach(() => db.close())

  const daily = (docId = doc) => listVersions(db, docId).filter((v) => v.kind === 'daily')
  const checkpoints = (docId = doc) => listVersions(db, docId).filter((v) => v.kind === 'checkpoint')

  describe('saveDaily', () => {
    it('saves a daily version', () => {
      saveDaily(db, doc, day(5), state(1), 1000)

      expect(listVersions(db, doc)).toEqual([
        { id: expect.any(Number), kind: 'daily', day: day(5), name: null, createdBy: null, savedAt: 1000, pinned: false },
      ])
    })

    it('replaces the save from the same day', () => {
      saveDaily(db, doc, day(5), state(1), 1000)
      saveDaily(db, doc, day(5), state(2), 2000)

      const [only, ...rest] = daily()
      expect(rest).toEqual([])
      expect(only.savedAt).toBe(2000)
      expect(getVersionState(db, doc, only.id)).toEqual(state(2))
    })

    it('keeps one save per day', () => {
      saveDaily(db, doc, day(5), state(1), 1000)
      saveDaily(db, doc, day(6), state(2), 2000)

      expect(daily().map((v) => v.day)).toEqual([day(6), day(5)])
    })

    it(`keeps only the newest ${MAX_DAILY_SAVES} days`, () => {
      for (let n = 1; n <= 9; n++) saveDaily(db, doc, day(n), state(n), n * 1000)

      expect(daily().map((v) => v.day)).toEqual([day(9), day(8), day(7), day(6), day(5), day(4), day(3)])
    })

    it('counts days with saves, not calendar days', () => {
      // Edits on the 1st, then nothing until the 20th: the 1st is still kept.
      saveDaily(db, doc, day(1), state(1), 1000)
      saveDaily(db, doc, day(20), state(2), 2000)

      expect(daily().map((v) => v.day)).toEqual([day(20), day(1)])
    })

    it('never touches checkpoints', () => {
      addCheckpoint(db, doc, 'Draft', alice, state(0), 500)
      for (let n = 1; n <= 9; n++) saveDaily(db, doc, day(n), state(n), n * 1000)

      expect(checkpoints().map((v) => v.name)).toEqual(['Draft'])
    })

    it("never touches other documents' saves", () => {
      saveDaily(db, otherDoc, day(1), state(1), 500)
      for (let n = 2; n <= 10; n++) saveDaily(db, doc, day(n), state(n), n * 1000)

      expect(daily(otherDoc).map((v) => v.day)).toEqual([day(1)])
    })
  })

  describe('addCheckpoint', () => {
    it('saves a named checkpoint and says who saved it', () => {
      const result = addCheckpoint(db, doc, 'Before final edits', alice, state(7), 1000)

      expect(result).toEqual({ id: expect.any(Number), removed: null })
      expect(listVersions(db, doc)).toEqual([
        {
          id: (result as { id: number }).id,
          kind: 'checkpoint',
          day: null,
          name: 'Before final edits',
          createdBy: { id: alice, displayName: 'Alice' },
          savedAt: 1000,
          pinned: false,
        },
      ])
    })

    it('lists checkpoints the server made with no creator', () => {
      addCheckpoint(db, doc, 'Before restoring', null, state(1), 1000)
      expect(checkpoints()[0].createdBy).toBeNull()
    })

    it(`removes the oldest checkpoint to make room once there are ${MAX_CHECKPOINTS}`, () => {
      for (let n = 1; n <= MAX_CHECKPOINTS; n++) addCheckpoint(db, doc, `v${n}`, alice, state(n), n * 1000)

      const result = addCheckpoint(db, doc, 'newest', alice, state(99), 99_000)

      expect(result).toEqual({ id: expect.any(Number), removed: 'v1' })
      const names = checkpoints().map((v) => v.name)
      expect(names).toHaveLength(MAX_CHECKPOINTS)
      expect(names).toContain('newest')
      expect(names).not.toContain('v1')
    })

    it('skips pinned checkpoints when making room', () => {
      for (let n = 1; n <= MAX_CHECKPOINTS; n++) addCheckpoint(db, doc, `v${n}`, alice, state(n), n * 1000)
      const v1 = checkpoints().find((v) => v.name === 'v1')!
      setPinned(db, doc, v1.id, true)

      const result = addCheckpoint(db, doc, 'newest', alice, state(99), 99_000)

      expect(result).toEqual({ id: expect.any(Number), removed: 'v2' })
      expect(checkpoints().map((v) => v.name)).toContain('v1')
    })

    it('refuses, saving nothing, when every checkpoint is pinned', () => {
      for (let n = 1; n <= MAX_CHECKPOINTS; n++) {
        const added = addCheckpoint(db, doc, `v${n}`, alice, state(n), n * 1000) as { id: number }
        setPinned(db, doc, added.id, true)
      }

      expect(addCheckpoint(db, doc, 'newest', alice, state(99), 99_000)).toBe('all-pinned')
      expect(checkpoints().map((v) => v.name)).not.toContain('newest')
    })

    it("does not count other documents' checkpoints", () => {
      for (let n = 1; n <= MAX_CHECKPOINTS; n++) addCheckpoint(db, otherDoc, `o${n}`, alice, state(n), n * 1000)

      expect(addCheckpoint(db, doc, 'mine', alice, state(1), 1000)).toEqual({ id: expect.any(Number), removed: null })
      expect(checkpoints(otherDoc)).toHaveLength(MAX_CHECKPOINTS)
    })
  })

  describe('listVersions', () => {
    it("lists only this document's versions, newest first", () => {
      saveDaily(db, doc, day(5), state(1), 1000)
      addCheckpoint(db, doc, 'Draft', alice, state(2), 3000)
      saveDaily(db, doc, day(6), state(3), 2000)
      addCheckpoint(db, otherDoc, 'Not mine', alice, state(4), 4000)

      expect(listVersions(db, doc).map((v) => v.savedAt)).toEqual([3000, 2000, 1000])
    })

    it('lists nothing for a document without versions', () => {
      expect(listVersions(db, doc)).toEqual([])
    })
  })

  describe('getVersionState', () => {
    it('gives back exactly what was saved', () => {
      const added = addCheckpoint(db, doc, 'Draft', alice, state(10, 20, 30), 1000) as { id: number }
      expect(getVersionState(db, doc, added.id)).toEqual(state(10, 20, 30))
    })

    it("refuses another document's version", () => {
      const theirs = addCheckpoint(db, otherDoc, 'Theirs', alice, state(1), 1000) as { id: number }
      expect(getVersionState(db, doc, theirs.id)).toBeNull()
    })

    it('answers null for a version that does not exist', () => {
      expect(getVersionState(db, doc, 12345)).toBeNull()
    })
  })

  describe('setPinned', () => {
    it('pins and unpins a checkpoint', () => {
      const added = addCheckpoint(db, doc, 'Draft', alice, state(1), 1000) as { id: number }

      expect(setPinned(db, doc, added.id, true)).toBe(true)
      expect(checkpoints()[0].pinned).toBe(true)
      expect(setPinned(db, doc, added.id, false)).toBe(true)
      expect(checkpoints()[0].pinned).toBe(false)
    })

    it('cannot pin a daily save', () => {
      saveDaily(db, doc, day(5), state(1), 1000)
      expect(setPinned(db, doc, daily()[0].id, true)).toBe(false)
      expect(daily()[0].pinned).toBe(false)
    })

    it("cannot pin another document's checkpoint", () => {
      const theirs = addCheckpoint(db, otherDoc, 'Theirs', alice, state(1), 1000) as { id: number }
      expect(setPinned(db, doc, theirs.id, true)).toBe(false)
      expect(checkpoints(otherDoc)[0].pinned).toBe(false)
    })
  })

  describe('deleteCheckpoint', () => {
    it('deletes a checkpoint', () => {
      const added = addCheckpoint(db, doc, 'Draft', alice, state(1), 1000) as { id: number }

      expect(deleteCheckpoint(db, doc, added.id)).toBe(true)
      expect(checkpoints()).toEqual([])
    })

    it('cannot delete a daily save', () => {
      saveDaily(db, doc, day(5), state(1), 1000)
      expect(deleteCheckpoint(db, doc, daily()[0].id)).toBe(false)
      expect(daily()).toHaveLength(1)
    })

    it("cannot delete another document's checkpoint", () => {
      const theirs = addCheckpoint(db, otherDoc, 'Theirs', alice, state(1), 1000) as { id: number }
      expect(deleteCheckpoint(db, doc, theirs.id)).toBe(false)
      expect(checkpoints(otherDoc)).toHaveLength(1)
    })

    it('answers false for a checkpoint that does not exist', () => {
      expect(deleteCheckpoint(db, doc, 12345)).toBe(false)
    })
  })
})
