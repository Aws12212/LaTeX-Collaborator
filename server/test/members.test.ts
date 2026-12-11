// Owners removing people, locking documents, and letting people in.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as Y from 'yjs'
import { LOCKED_CLOSE_CODE, REMOVED_CLOSE_CODE } from '../../shared/access.ts'
import { type RunningServer, startServer } from '../src/app.ts'
import { claimsOnlyAccount } from '../src/room.ts'
import { api, connect, type SignedIn, signUp, synced, tempDir, type TestClient, waitFor } from './helpers.ts'

describe('members', () => {
  let server: RunningServer
  let data: Awaited<ReturnType<typeof tempDir>>
  let url: string
  let owner: SignedIn
  let bob: SignedIn
  let doc: string
  let clients: TestClient[]

  beforeEach(async () => {
    data = await tempDir()
    clients = []
    server = await startServer({ dataDir: data.dir, latex: null })
    url = `http://127.0.0.1:${server.port}`
    owner = await signUp(url, 'Olive')
    bob = await signUp(url, 'Bob')
    doc = (await api(url, 'POST', '/api/docs', { as: owner })).body.id
  })

  afterEach(async () => {
    for (const client of clients) client.close()
    await server.close()
    await data.remove()
  })

  /** Opens the document as `who`, recording the close codes the server sends. */
  const open = (who: SignedIn) => {
    const client = connect(server.port, doc, who.cookie)
    const closeCodes: number[] = []
    client.provider.on('connection-close', (event) => {
      if (event) closeCodes.push(event.code)
    })
    clients.push(client)
    return { client, closeCodes }
  }
  const remove = (who: SignedIn, as = owner) => api(url, 'POST', `/api/docs/${doc}/members/${who.account.id}/block`, { as })
  const members = async () => (await api(url, 'GET', `/api/docs/${doc}/members`, { as: owner })).body

  it('lists everyone who has opened the document', async () => {
    const { client } = open(bob)
    await synced(client)

    const list = await members()
    expect(list.locked).toBe(false)
    expect(list.members.map((m: any) => [m.displayName, m.isOwner, m.blocked])).toEqual([
      ['Olive', true, false],
      ['Bob', false, false],
    ])
    expect(list.members[1].lastSeenAt).toBeGreaterThan(0)
  })

  it('disconnects a removed person at once and keeps them out', async () => {
    const { client, closeCodes } = open(bob)
    await synced(client)

    expect((await remove(bob)).status).toBe(200)
    await waitFor(() => closeCodes.includes(REMOVED_CLOSE_CODE), 'Bob to be disconnected')

    // Coming back fails the same way, and so does everything else.
    const again = open(bob)
    await waitFor(() => again.closeCodes.includes(REMOVED_CLOSE_CODE), 'Bob to be refused')
    expect((await api(url, 'GET', `/api/docs/${doc}/versions`, { as: bob })).status).toBe(403)
    expect((await api(url, 'POST', `/api/docs/${doc}/compile`, { as: bob })).status).toBe(403)
    expect((await api(url, 'GET', `/api/docs/${doc}`, { as: bob })).body).toMatchObject({ access: 'removed', owners: [] })
    expect((await members()).members.find((m: any) => m.id === bob.account.id).blocked).toBe(true)
  })

  it('lets a removed person back in', async () => {
    await remove(bob)
    await api(url, 'DELETE', `/api/docs/${doc}/members/${bob.account.id}/block`, { as: owner })

    const { client } = open(bob)
    await synced(client)
    expect((await api(url, 'GET', `/api/docs/${doc}`, { as: bob })).body.access).toBe('open')
  })

  it('never removes an owner, and only owners can remove', async () => {
    expect((await remove(owner)).status).toBe(409)
    expect((await remove(owner, bob)).status).toBe(403)
    expect((await api(url, 'GET', `/api/docs/${doc}/members`, { as: bob })).status).toBe(403)
  })

  it('keeps newcomers out of a locked document, but not members', async () => {
    const first = open(bob)
    await synced(first.client) // Bob is a member now
    first.client.close()
    expect((await api(url, 'PATCH', `/api/docs/${doc}/access`, { as: owner, body: { locked: true } })).status).toBe(200)

    const carol = await signUp(url, 'Carol')
    const refused = open(carol)
    await waitFor(() => refused.closeCodes.includes(LOCKED_CLOSE_CODE), 'Carol to be refused')
    expect((await api(url, 'GET', `/api/docs/${doc}`, { as: carol })).body.access).toBe('locked')

    const { client } = open(bob)
    await synced(client)

    // An owner lets Carol in by her ID.
    expect((await api(url, 'POST', `/api/docs/${doc}/members`, { as: owner, body: { accountId: carol.account.id } })).status).toBe(200)
    const allowed = open(carol)
    await synced(allowed.client)
  })

  it('ignores presence that claims to be someone else', async () => {
    const watcher = open(owner)
    const liar = open(bob)
    await Promise.all([synced(watcher.client), synced(liar.client)])
    const seen = () => [...watcher.client.provider.awareness.getStates().values()].map((s: any) => s.user?.name)

    liar.client.provider.awareness.setLocalStateField('user', { accountId: owner.account.id, name: 'Fake Olive' })
    await new Promise((resolve) => setTimeout(resolve, 300)) // plenty of time to arrive, if it could
    expect(seen()).not.toContain('Fake Olive')

    // The same person telling the truth gets through.
    liar.client.provider.awareness.setLocalStateField('user', { accountId: bob.account.id, name: 'Bob' })
    await waitFor(() => seen().includes('Bob'), 'the honest presence')
  })
})

describe('claimsOnlyAccount', () => {
  const updateFrom = (user: unknown) => {
    const doc = new Y.Doc()
    const awareness = new awarenessProtocol.Awareness(doc)
    awareness.setLocalStateField('user', user)
    return awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID])
  }

  it('accepts your own account, no account, and leaving', () => {
    expect(claimsOnlyAccount(updateFrom({ accountId: 'bob', name: 'Bob' }), 'bob')).toBe(true)
    expect(claimsOnlyAccount(updateFrom({ name: 'Bob' }), 'bob')).toBe(true)
    const doc = new Y.Doc()
    const awareness = new awarenessProtocol.Awareness(doc)
    awareness.setLocalState(null)
    expect(claimsOnlyAccount(awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]), 'bob')).toBe(true)
  })

  it("rejects someone else's account, and garbage", () => {
    expect(claimsOnlyAccount(updateFrom({ accountId: 'olive' }), 'bob')).toBe(false)
    expect(claimsOnlyAccount(updateFrom({ accountId: 'olive' }), null)).toBe(false)
    expect(claimsOnlyAccount(new Uint8Array([5, 1]), 'bob')).toBe(false)
  })
})
