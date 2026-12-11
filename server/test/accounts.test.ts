import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { normalizeDisplayName } from '../src/accounts.ts'
import { type RunningServer, type ServerOptions, startServer } from '../src/app.ts'
import { openDatabase } from '../src/db.ts'
import { api, signUp, tempDir } from './helpers.ts'

describe('accounts', () => {
  let server: RunningServer
  let data: Awaited<ReturnType<typeof tempDir>>
  let url: string

  const start = async (options: Partial<ServerOptions> = {}) => {
    server = await startServer({ dataDir: data.dir, latex: null, ...options })
    url = `http://127.0.0.1:${server.port}`
  }

  beforeEach(async () => {
    data = await tempDir()
    await start()
  })

  afterEach(async () => {
    await server.close()
    await data.remove()
  })

  it('creates a guest account and keeps its key in a protected cookie', async () => {
    const response = await api(url, 'POST', '/api/accounts', { body: { displayName: 'Ada' } })

    expect(response.status).toBe(201)
    expect(response.body.account).toMatchObject({ displayName: 'Ada', hasEmail: false })
    const cookie = response.headers.get('set-cookie')!
    expect(cookie).toMatch(/^collab_tex_key=[A-Za-z0-9_-]{43};/)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    expect(cookie).not.toContain('Secure') // plain HTTP here
  })

  it('marks the cookie Secure when the browser used HTTPS', async () => {
    const response = await api(url, 'POST', '/api/accounts', { headers: { 'X-Forwarded-Proto': 'https' } })
    expect(response.headers.get('set-cookie')).toContain('Secure')
  })

  it('gives new accounts a guest name', async () => {
    const { account } = await signUp(url)
    expect(account.displayName).toMatch(/^Guest \d{3}$/)
  })

  it('recognises the account from its cookie, and nobody without one', async () => {
    const alice = await signUp(url, 'Alice')

    expect((await api(url, 'GET', '/api/me', { as: alice })).body.account).toEqual(alice.account)
    expect((await api(url, 'GET', '/api/me')).status).toBe(401)
    expect(
      (await api(url, 'GET', '/api/me', { headers: { Cookie: 'collab_tex_key=made-up' } })).status,
    ).toBe(401)
  })

  it('keeps the existing account when a signed-in browser asks for one', async () => {
    const alice = await signUp(url, 'Alice')
    const again = await api(url, 'POST', '/api/accounts', { as: alice })

    expect(again.status).toBe(200)
    expect(again.body.account.id).toBe(alice.account.id)
    expect(again.headers.get('set-cookie')).toBeNull()
  })

  it('renames an account, rejecting names that are empty once cleaned up', async () => {
    const alice = await signUp(url, 'Alice')

    const renamed = await api(url, 'PATCH', '/api/me', { as: alice, body: { displayName: '  Alice  B. ' } })
    expect(renamed.body.account.displayName).toBe('Alice B.')
    expect((await api(url, 'PATCH', '/api/me', { as: alice, body: { displayName: '   ' } })).status).toBe(400)
    expect((await api(url, 'PATCH', '/api/me', { body: { displayName: 'Mallory' } })).status).toBe(401)
  })

  it('signs in on another browser with a recovery code', async () => {
    const alice = await signUp(url, 'Alice')
    const { code } = (await api(url, 'GET', '/api/me/recovery-code', { as: alice })).body

    const signIn = await api(url, 'POST', '/api/session', { body: { code } })
    expect(signIn.status).toBe(200)
    expect(signIn.body.account.id).toBe(alice.account.id)
    expect(signIn.headers.get('set-cookie')).toMatch(/^collab_tex_key=/)

    expect((await api(url, 'POST', '/api/session', { body: { code: 'wrong' } })).status).toBe(401)
    expect((await api(url, 'GET', '/api/me/recovery-code')).status).toBe(401)
  })

  it('signs out by making the browser forget the key, keeping the account', async () => {
    const alice = await signUp(url, 'Alice')
    const { code } = (await api(url, 'GET', '/api/me/recovery-code', { as: alice })).body

    const signOut = await api(url, 'DELETE', '/api/session', { as: alice })
    expect(signOut.status).toBe(200)
    const cookie = signOut.headers.get('set-cookie')!
    expect(cookie).toMatch(/^collab_tex_key=;/)
    expect(cookie).toContain('Max-Age=0')

    // The account is still there: its code signs back in.
    const signIn = await api(url, 'POST', '/api/session', { body: { code } })
    expect(signIn.body.account.id).toBe(alice.account.id)
  })

  it('stores only a hash of each key', async () => {
    const alice = await signUp(url, 'Alice')
    const key = alice.cookie.split('=')[1]
    await server.close()

    const db = openDatabase(path.join(data.dir, 'app.db'))
    const row = db.prepare('SELECT key_hash FROM accounts WHERE id = ?').get(alice.account.id) as {
      key_hash: string
    }
    db.close()
    expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(row.key_hash).not.toContain(key)

    await start() // for afterEach
  })

  it('keeps accounts across a server restart', async () => {
    const alice = await signUp(url, 'Alice')
    await server.close()
    await start()

    expect((await api(url, 'GET', '/api/me', { as: alice })).body.account.id).toBe(alice.account.id)
  })

  it('limits how many accounts one address can create', async () => {
    await server.close()
    await start({ accountsPerHour: 2 })

    await signUp(url)
    await signUp(url)
    expect((await api(url, 'POST', '/api/accounts')).status).toBe(429)
  })

  it('ignores a forged proxy address header unless told the proxy is there', async () => {
    await server.close()
    await start({ accountsPerHour: 1 })

    const forged = (ip: string) => api(url, 'POST', '/api/accounts', { headers: { 'Fly-Client-IP': ip } })
    expect((await forged('1.1.1.1')).status).toBe(201)
    expect((await forged('2.2.2.2')).status).toBe(429)

    await server.close()
    await start({ accountsPerHour: 1, trustProxy: true })
    expect((await forged('3.3.3.3')).status).toBe(201)
    expect((await forged('4.4.4.4')).status).toBe(201)
  })
})

describe('documents with owners', () => {
  let server: RunningServer
  let data: Awaited<ReturnType<typeof tempDir>>
  let url: string

  beforeEach(async () => {
    data = await tempDir()
    server = await startServer({ dataDir: data.dir, latex: null })
    url = `http://127.0.0.1:${server.port}`
  })

  afterEach(async () => {
    await server.close()
    await data.remove()
  })

  it('needs an account to create a document', async () => {
    expect((await api(url, 'POST', '/api/docs')).status).toBe(401)
  })

  it("makes the creator the owner, in the creator's time zone", async () => {
    const alice = await signUp(url, 'Alice')
    const created = await api(url, 'POST', '/api/docs', { as: alice, body: { timeZone: 'America/Toronto' } })
    expect(created.status).toBe(201)

    const info = await api(url, 'GET', `/api/docs/${created.body.id}`, { as: alice })
    expect(info.body).toEqual({
      id: created.body.id,
      access: 'open',
      hasOwners: true,
      timeZone: 'America/Toronto',
      owners: [{ id: alice.account.id, displayName: 'Alice' }],
      youAreOwner: true,
      locked: false,
    })
  })

  it('tells other people they are not owners', async () => {
    const alice = await signUp(url, 'Alice')
    const bob = await signUp(url, 'Bob')
    const { id } = (await api(url, 'POST', '/api/docs', { as: alice })).body

    expect((await api(url, 'GET', `/api/docs/${id}`, { as: bob })).body.youAreOwner).toBe(false)
    expect((await api(url, 'GET', `/api/docs/${id}`)).body.youAreOwner).toBe(false)
  })

  it('falls back to UTC for a missing or made-up time zone', async () => {
    const alice = await signUp(url, 'Alice')
    const created = await api(url, 'POST', '/api/docs', { as: alice, body: { timeZone: 'Mars/Olympus' } })
    expect(created.body.timeZone).toBe('UTC')
  })

  it('reports documents opened by link before accounts existed as having no owners', async () => {
    const info = await api(url, 'GET', '/api/docs/oldlinkdoc')
    expect(info.body).toMatchObject({ hasOwners: false, owners: [], timeZone: null, youAreOwner: false })
  })
})

describe('normalizeDisplayName', () => {
  it.each([
    ['  Ada   Lovelace ', 'Ada Lovelace'],
    ['Ada\u0000​', 'Ada'],
    ['x'.repeat(40), 'x'.repeat(32)],
  ])('cleans %j to %j', (input, expected) => {
    expect(normalizeDisplayName(input)).toBe(expected)
  })

  it.each([[''], ['   '], ['​'], [42], [null]])('rejects %j', (input) => {
    expect(normalizeDisplayName(input)).toBeNull()
  })
})
