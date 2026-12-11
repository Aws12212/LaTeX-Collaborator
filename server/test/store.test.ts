import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DocStore } from '../src/store.ts'
import { tempDir } from './helpers.ts'

describe('DocStore', () => {
  let data: Awaited<ReturnType<typeof tempDir>>

  beforeEach(async () => {
    data = await tempDir()
  })
  afterEach(() => data.remove())

  it('saves and loads a document', async () => {
    const store = new DocStore(data.dir)
    await store.save('doc', new Uint8Array([1, 2, 3]))
    expect(await store.load('doc')).toEqual(Buffer.from([1, 2, 3]))
  })

  it('reports a failed save to the caller without crashing the process', async () => {
    // Make saving impossible: put a file where the documents folder should be.
    await writeFile(path.join(data.dir, 'docs'), 'not a folder')
    const store = new DocStore(data.dir)

    await expect(store.save('doc', new Uint8Array([1]))).rejects.toThrow()
    // A failure that escaped as an unhandled rejection would stop Node; Vitest
    // reports those as errors, failing this run. Give one a moment to surface.
    await new Promise((resolve) => setTimeout(resolve, 50))
    await store.idle()
  })
})
