// The version history API, on top of the data layer in versions.ts.
// These pass only once versions.ts is implemented.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { type RunningServer, startServer } from '../src/app.ts'
import { dayIn } from '../src/history.ts'
import { api, connect, type SignedIn, signUp, synced, tempDir, type TestClient, waitFor } from './helpers.ts'

describe('dayIn', () => {
  it("gives the date in the document's time zone", () => {
    const moment = Date.UTC(2026, 11, 6, 23, 30) // 6 Dec, 23:30 UTC
    expect(dayIn('UTC', moment)).toBe('2026-12-06')
    expect(dayIn('Asia/Tokyo', moment)).toBe('2026-12-07') // already the next morning
    expect(dayIn('America/Vancouver', moment)).toBe('2026-12-06')
  })
})

describe('version history API', () => {
  let server: RunningServer
  let data: Awaited<ReturnType<typeof tempDir>>
  let url: string
  let alice: SignedIn
  let bob: SignedIn
  let doc: string
  let clients: TestClient[]

  beforeEach(async () => {
    data = await tempDir()
    clients = []
    server = await startServer({ dataDir: data.dir, latex: null, saveDebounceMs: 20, dailySaveIntervalMs: 0 })
    url = `http://127.0.0.1:${server.port}`
    alice = await signUp(url, 'Alice')
    bob = await signUp(url, 'Bob')
    doc = (await api(url, 'POST', '/api/docs', { as: alice, body: { timeZone: 'America/Toronto' } })).body.id
  })

  afterEach(async () => {
    for (const client of clients) client.close()
    await server.close()
    await data.remove()
  })

  const open = async () => {
    const client = connect(server.port, doc)
    clients.push(client)
    await synced(client)
    return client
  }
  const versions = async (as: SignedIn = alice) => (await api(url, 'GET', `/api/docs/${doc}/versions`, { as })).body
  const save = (name: unknown, as: SignedIn = alice) => api(url, 'POST', `/api/docs/${doc}/versions`, { as, body: { name } })
  const setMain = (client: TestClient, text: string) =>
    client.doc.transact(() => {
      client.text.delete(0, client.text.length)
      client.text.insert(0, text)
    })

  it('needs an account, and a document that has owners', async () => {
    expect((await api(url, 'GET', `/api/docs/${doc}/versions`)).status).toBe(401)
    expect((await api(url, 'GET', '/api/docs/oldlinkdoc/versions', { as: alice })).status).toBe(404)
  })

  it('lists versions with the limits and whether you can manage them', async () => {
    expect(await versions(alice)).toEqual({ versions: [], limits: { daily: 7, checkpoints: 20 }, canManage: true })
    expect((await versions(bob)).canManage).toBe(false)
  })

  it('keeps a daily save of the latest edits, dated in the document time zone', async () => {
    const client = await open()
    setMain(client, 'today’s work')

    let daily: any
    await waitFor(() => {
      void versions().then((body) => (daily = body.versions.find((v: any) => v.kind === 'daily')))
      return daily !== undefined
    }, 'a daily save')
    expect(daily.day).toBe(dayIn('America/Toronto', Date.now()))
  })

  it('saves a named checkpoint for anyone signed in', async () => {
    await open()
    const saved = await save('  Draft for review ', bob)

    expect(saved.status).toBe(201)
    expect(saved.body).toEqual({ id: expect.any(Number), removed: null })
    const [checkpoint] = (await versions()).versions
    expect(checkpoint).toMatchObject({ kind: 'checkpoint', name: 'Draft for review', createdBy: { displayName: 'Bob' } })
  })

  it('needs a name for a checkpoint', async () => {
    expect((await save('   ')).status).toBe(400)
    expect((await save(42)).status).toBe(400)
  })

  it('restores an earlier version for everyone, and can undo it', async () => {
    const alicesBrowser = await open()
    const bobsBrowser = await open()
    setMain(alicesBrowser, 'version one')
    alicesBrowser.files.set('notes.tex', new Y.Text('notes'))
    await waitFor(() => bobsBrowser.text.toString() === 'version one', 'edit to reach Bob')
    const { id } = (await save('One')).body

    setMain(alicesBrowser, 'version two, later')
    alicesBrowser.files.delete('notes.tex')
    alicesBrowser.files.set('extra.tex', new Y.Text('added later'))
    await waitFor(() => bobsBrowser.files.has('extra.tex'), 'later edits to reach Bob')

    const restored = await api(url, 'POST', `/api/docs/${doc}/versions/${id}/restore`, { as: bob })
    expect(restored.status).toBe(200)

    // Both browsers see the old files: notes.tex back, extra.tex gone.
    for (const browser of [alicesBrowser, bobsBrowser]) {
      await waitFor(() => browser.text.toString() === 'version one', 'restored text')
      await waitFor(() => browser.files.has('notes.tex') && !browser.files.has('extra.tex'), 'restored files')
    }

    // The text from just before the restore was kept, so the restore can be undone.
    const backup = (await versions()).versions.find((v: any) => v.name === 'Before restoring “One”')
    expect(backup).toMatchObject({ kind: 'checkpoint', createdBy: null })
    await api(url, 'POST', `/api/docs/${doc}/versions/${backup.id}/restore`, { as: alice })
    await waitFor(() => bobsBrowser.text.toString() === 'version two, later', 'undo of the restore')
  })

  it("will not restore another document's version", async () => {
    const otherDoc = (await api(url, 'POST', '/api/docs', { as: alice })).body.id
    const other = connect(server.port, otherDoc)
    clients.push(other)
    await synced(other)
    const theirs = await api(url, 'POST', `/api/docs/${otherDoc}/versions`, { as: alice, body: { name: 'Theirs' } })

    const response = await api(url, 'POST', `/api/docs/${doc}/versions/${theirs.body.id}/restore`, { as: alice })
    expect(response.status).toBe(404)
  })

  it('lets only owners pin and delete checkpoints', async () => {
    await open()
    const { id } = (await save('Keep me')).body
    const pin = (as: SignedIn) => api(url, 'PATCH', `/api/docs/${doc}/versions/${id}`, { as, body: { pinned: true } })
    const remove = (as: SignedIn) => api(url, 'DELETE', `/api/docs/${doc}/versions/${id}`, { as })

    expect((await pin(bob)).status).toBe(403)
    expect((await pin(alice)).status).toBe(200)
    expect((await versions()).versions[0].pinned).toBe(true)

    expect((await remove(bob)).status).toBe(403)
    expect((await remove(alice)).status).toBe(200)
    expect((await versions()).versions).toEqual([])
  })

  it('tells open browsers when versions change', async () => {
    const client = await open()
    const meta = client.doc.getMap('meta')
    const before = meta.get('infoVersion')

    await save('Ping')
    await waitFor(() => meta.get('infoVersion') !== before, 'refresh signal')
  })
})
