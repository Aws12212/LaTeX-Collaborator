// =============================================================================
// The specification for YOUR PART, server/src/owners.ts. These tests fail
// until you implement it. Read a failing test to see exactly what is expected.
//
//   npm test -w server -- owners
//
// Add your own tests too, for cases you think of that these miss.
// =============================================================================
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AccountStore } from '../src/accounts.ts'
import { type RunningServer, startServer } from '../src/app.ts'
import { type Database, openDatabase } from '../src/db.ts'
import { DocumentStore } from '../src/documents.ts'
import { addOwner, isOwner, removeOwner, setTimeZone } from '../src/owners.ts'
import { api, connect, type SignedIn, signUp, synced, tempDir, type TestClient, waitFor } from './helpers.ts'

describe('the owner data layer', () => {
  let db: Database
  let documents: DocumentStore
  let alice: string
  let bob: string
  let doc: string

  beforeEach(() => {
    db = openDatabase(':memory:')
    const accounts = new AccountStore(db)
    documents = new DocumentStore(db)
    alice = accounts.create('Alice').account.id
    bob = accounts.create('Bob').account.id
    doc = documents.create(alice, 'UTC').id
  })

  afterEach(() => db.close())

  it('knows who owns a document', () => {
    expect(isOwner(db, doc, alice)).toBe(true)
    expect(isOwner(db, doc, bob)).toBe(false)
    expect(isOwner(db, 'no-such-doc', alice)).toBe(false)
  })

  it('adds an owner, and adding them again changes nothing', () => {
    addOwner(db, doc, bob, alice)
    addOwner(db, doc, bob, alice)

    expect(isOwner(db, doc, bob)).toBe(true)
    expect(documents.listOwners(doc).map((owner) => owner.id)).toEqual([alice, bob])
  })

  it('removes an owner', () => {
    addOwner(db, doc, bob, alice)

    expect(removeOwner(db, doc, bob)).toBe('removed')
    expect(isOwner(db, doc, bob)).toBe(false)
  })

  it('says so when the account was not an owner', () => {
    expect(removeOwner(db, doc, bob)).toBe('not-an-owner')
  })

  it('never removes the last owner', () => {
    expect(removeOwner(db, doc, alice)).toBe('last-owner')
    expect(isOwner(db, doc, alice)).toBe(true)
  })

  it('saves the time zone', () => {
    setTimeZone(db, doc, 'Asia/Tokyo')
    expect(documents.get(doc)?.timeZone).toBe('Asia/Tokyo')
  })
})

describe('the owner endpoints', () => {
  let server: RunningServer
  let data: Awaited<ReturnType<typeof tempDir>>
  let url: string
  let alice: SignedIn
  let bob: SignedIn
  let carol: SignedIn
  let doc: string
  let client: TestClient | null

  beforeEach(async () => {
    data = await tempDir()
    client = null
    server = await startServer({ dataDir: data.dir, latex: null })
    url = `http://127.0.0.1:${server.port}`
    alice = await signUp(url, 'Alice')
    bob = await signUp(url, 'Bob')
    carol = await signUp(url, 'Carol')
    doc = (await api(url, 'POST', '/api/docs', { as: alice })).body.id
  })

  afterEach(async () => {
    client?.close()
    await server.close()
    await data.remove()
  })

  const owners = (ids: SignedIn[]) => ids.map((who) => ({ id: who.account.id, displayName: who.account.displayName }))

  describe('POST /api/docs/:docId/owners', () => {
    const add = (as: SignedIn | undefined, body: unknown, docId = doc) =>
      api(url, 'POST', `/api/docs/${docId}/owners`, { as, body })

    it('lets an owner make someone else an owner', async () => {
      const response = await add(alice, { accountId: bob.account.id })

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ owners: owners([alice, bob]) })
    })

    it('gives new owners the same power', async () => {
      await add(alice, { accountId: bob.account.id })
      expect((await add(bob, { accountId: carol.account.id })).status).toBe(200)
    })

    it('needs you to be signed in', async () => {
      expect((await add(undefined, { accountId: bob.account.id })).status).toBe(401)
    })

    it('answers 404 for a document with no owners', async () => {
      expect((await add(alice, { accountId: bob.account.id }, 'oldlinkdoc')).status).toBe(404)
    })

    it('refuses people who are not owners', async () => {
      expect((await add(bob, { accountId: bob.account.id })).status).toBe(403)
      expect((await add(bob, { accountId: carol.account.id })).status).toBe(403)
    })

    it.each([
      ['no accountId', {}],
      ['an accountId that is not a string', { accountId: 42 }],
      ['an account that does not exist', { accountId: 'nosuchaccount' }],
    ])('rejects %s', async (_label, body) => {
      expect((await add(alice, body)).status).toBe(400)
    })

    it('tells browsers with the document open to refresh', async () => {
      client = connect(server.port, doc)
      await synced(client)
      const meta = client.doc.getMap('meta')
      const before = meta.get('infoVersion')

      await add(alice, { accountId: bob.account.id })
      await waitFor(() => meta.get('infoVersion') !== before, 'infoVersion to change')
    })
  })

  describe('DELETE /api/docs/:docId/owners/:accountId', () => {
    const remove = (as: SignedIn | undefined, target: SignedIn) =>
      api(url, 'DELETE', `/api/docs/${doc}/owners/${target.account.id}`, { as })

    beforeEach(async () => {
      // Assumes adding owners works; get the POST tests passing first.
      await api(url, 'POST', `/api/docs/${doc}/owners`, { as: alice, body: { accountId: bob.account.id } })
    })

    it('lets an owner remove another owner', async () => {
      const response = await remove(alice, bob)

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ owners: owners([alice]) })
    })

    it('lets owners remove themselves while another owner remains', async () => {
      expect((await remove(bob, bob)).status).toBe(200)
    })

    it('never removes the last owner', async () => {
      await remove(alice, bob)
      expect((await remove(alice, alice)).status).toBe(409)
    })

    it('answers 404 for an account that is not an owner', async () => {
      expect((await remove(alice, carol)).status).toBe(404)
    })

    it('refuses people who are not owners', async () => {
      expect((await remove(carol, bob)).status).toBe(403)
      expect((await remove(undefined, bob)).status).toBe(401)
    })
  })

  describe('PATCH /api/docs/:docId/settings', () => {
    const update = (as: SignedIn | undefined, body: unknown) =>
      api(url, 'PATCH', `/api/docs/${doc}/settings`, { as, body })

    it('lets an owner change the time zone', async () => {
      const response = await update(alice, { timeZone: 'Europe/Paris' })

      expect(response.status).toBe(200)
      expect(response.body).toEqual({ timeZone: 'Europe/Paris' })
      expect((await api(url, 'GET', `/api/docs/${doc}`)).body.timeZone).toBe('Europe/Paris')
    })

    it('rejects a time zone that does not exist', async () => {
      expect((await update(alice, { timeZone: 'Mars/Olympus' })).status).toBe(400)
      expect((await update(alice, {})).status).toBe(400)
    })

    it('refuses people who are not owners', async () => {
      expect((await update(bob, { timeZone: 'Europe/Paris' })).status).toBe(403)
      expect((await update(undefined, { timeZone: 'Europe/Paris' })).status).toBe(401)
    })
  })
})
