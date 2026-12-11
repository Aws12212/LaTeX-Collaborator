// "What changed" in a version, and who changed it: two real people edit
// through WebSockets, and each change must be credited to the right one.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type RunningServer, startServer } from '../src/app.ts'
import { api, connect, type SignedIn, signUp, synced, tempDir, type TestClient, waitFor } from './helpers.ts'

describe('changes per version', () => {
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
    server = await startServer({ dataDir: data.dir, latex: null, saveDebounceMs: 20, dailySaveIntervalMs: 60_000 })
    url = `http://127.0.0.1:${server.port}`
    alice = await signUp(url, 'Alice')
    bob = await signUp(url, 'Bob')
    doc = (await api(url, 'POST', '/api/docs', { as: alice })).body.id
  })

  afterEach(async () => {
    for (const client of clients) client.close()
    await server.close()
    await data.remove()
  })

  const open = async (who: SignedIn) => {
    const client = connect(server.port, doc, who.cookie)
    clients.push(client)
    await synced(client)
    return client
  }
  const save = async (name: string) =>
    (await api(url, 'POST', `/api/docs/${doc}/versions`, { as: alice, body: { name } })).body.id as number
  const changesOf = async (versionId: number) =>
    (await api(url, 'GET', `/api/docs/${doc}/versions/${versionId}/changes`, { as: alice })).body
  const settled = (a: TestClient, b: TestClient) =>
    waitFor(() => a.text.toString() === b.text.toString(), 'both copies to match')

  it("credits each person's additions and removals to them", async () => {
    const alicesBrowser = await open(alice)
    const bobsBrowser = await open(bob)
    const before = await save('Before')

    alicesBrowser.text.insert(0, '% Hello from Alice\n')
    await settled(alicesBrowser, bobsBrowser)
    const start = bobsBrowser.text.toString().indexOf('Write together')
    bobsBrowser.text.delete(start, 'Write together'.length)
    bobsBrowser.text.insert(start, 'Our talk')
    await settled(alicesBrowser, bobsBrowser)
    // Make sure the server has both edits before saving.
    const check = await open(alice)
    await waitFor(() => check.text.toString() === bobsBrowser.text.toString(), 'edits to reach the server')
    const after = await save('After')

    const changes = await changesOf(after)
    expect(changes.base).toMatchObject({ id: before, name: 'Before' })

    const totals = Object.fromEntries(changes.authors.map((a: any) => [a.name, { added: a.added, removed: a.removed }]))
    expect(totals).toEqual({
      Alice: { added: '% Hello from Alice\n'.length, removed: 0 },
      Bob: { added: 'Our talk'.length, removed: 'Write together'.length },
    })

    const [main] = changes.files
    expect(main).toMatchObject({ path: 'main.tex', status: 'changed' })
    const pieces = main.segments.filter((s: any) => s.type === 'added' || s.type === 'removed')
    expect(pieces).toEqual([
      { type: 'added', text: '% Hello from Alice\n', author: alice.account.id },
      { type: 'removed', text: 'Write together', author: bob.account.id },
      { type: 'added', text: 'Our talk', author: bob.account.id },
    ])
  })

  it('shortens long unchanged stretches', async () => {
    const browser = await open(alice)
    const before = await save('Before')
    browser.text.insert(browser.text.length, '% one more line at the end\n')
    const check = await open(bob)
    await waitFor(() => check.text.toString() === browser.text.toString(), 'edit to reach the server')

    const changes = await changesOf(await save('After'))
    const lines = check.text.toString().split('\n').length
    // The unchanged start is left out, apart from the two lines just before
    // the change (a blank line and \end{document}).
    expect(changes.files[0].segments).toEqual([
      { type: 'skip', lines: lines - 4 },
      { type: 'same', text: '\n\\end{document}\n' },
      { type: 'added', text: '% one more line at the end\n', author: alice.account.id },
    ])
    expect(changes.base.id).toBe(before)
  })

  it('credits a restore to the person who restored', async () => {
    const browser = await open(alice)
    const original = await save('Original')
    browser.text.insert(0, '% added by Alice\n')
    const check = await open(bob)
    await waitFor(() => check.text.toString() === browser.text.toString(), 'edit to reach the server')
    await save('With Alice’s line')

    await api(url, 'POST', `/api/docs/${doc}/versions/${original}/restore`, { as: bob })
    await waitFor(() => !browser.text.toString().startsWith('% added by Alice'), 'the restore')
    const afterRestore = await save('After restore')

    const changes = await changesOf(afterRestore)
    const removed = changes.files[0].segments.filter((s: any) => s.type === 'removed')
    expect(removed).toEqual([{ type: 'removed', text: '% added by Alice\n', author: bob.account.id }])
  })

  it('shows the oldest version as everything added, with no earlier version', async () => {
    await open(alice)
    const first = await save('First')
    const changes = await changesOf(first)

    expect(changes.base).toBeNull()
    expect(changes.files[0]).toMatchObject({ path: 'main.tex', status: 'added' })
  })

  it('needs an account and refuses other documents’ versions', async () => {
    await open(alice)
    const id = await save('Mine')
    expect((await api(url, 'GET', `/api/docs/${doc}/versions/${id}/changes`)).status).toBe(401)

    const other = (await api(url, 'POST', '/api/docs', { as: alice })).body.id
    expect((await api(url, 'GET', `/api/docs/${other}/versions/${id}/changes`, { as: alice })).status).toBe(404)
  })
})
