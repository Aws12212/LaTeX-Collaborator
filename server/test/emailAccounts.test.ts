import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type RunningServer, startServer } from '../src/app.ts'
import { openDatabase } from '../src/db.ts'
import { MemoryMailer } from '../src/mailer.ts'
import { api, type SignedIn, signUp, tempDir } from './helpers.ts'

const PUBLIC_URL = 'https://collab-tex.example'

describe('email and password accounts', () => {
  let server: RunningServer
  let data: Awaited<ReturnType<typeof tempDir>>
  let url: string
  let mailer: MemoryMailer
  let guest: SignedIn

  beforeEach(async () => {
    data = await tempDir()
    mailer = new MemoryMailer()
    server = await startServer({ dataDir: data.dir, latex: null, mailer, publicUrl: PUBLIC_URL })
    url = `http://127.0.0.1:${server.port}`
    guest = await signUp(url, 'Ada')
  })

  afterEach(async () => {
    await server.close()
    await data.remove()
  })

  const register = (as: SignedIn, email: unknown, password: unknown) =>
    api(url, 'POST', '/api/account/register', { as, body: { email, password } })
  const login = (email: string, password: string) =>
    api(url, 'POST', '/api/account/login', { body: { email, password } })
  const cookieOf = (response: { headers: Headers }): SignedIn => ({
    cookie: response.headers.get('set-cookie')!.split(';')[0],
    account: null as never,
  })
  /** The token from the newest email's link to `page`. */
  const tokenFromMail = (page: 'verify' | 'reset') => {
    const text = mailer.sent.at(-1)!.text
    return new RegExp(`${PUBLIC_URL}/${page}\\?token=([A-Za-z0-9_-]+)`).exec(text)![1]
  }

  it('turns a guest into an email account, keeping the same account', async () => {
    const response = await register(guest, '  Ada@Example.com ', 'correct horse')

    expect(response.status).toBe(200)
    expect(response.body.account).toMatchObject({
      id: guest.account.id,
      hasEmail: true,
      email: 'ada@example.com',
      emailVerified: false,
    })
    expect(mailer.sent).toHaveLength(1)
    expect(mailer.sent[0].to).toBe('ada@example.com')
  })

  it('stores only a slow hash of the password', async () => {
    await register(guest, 'ada@example.com', 'correct horse')
    await server.close()
    const db = openDatabase(path.join(data.dir, 'app.db'))
    const { password_hash } = db.prepare('SELECT password_hash FROM accounts WHERE id = ?').get(guest.account.id) as {
      password_hash: string
    }
    db.close()
    expect(password_hash).toMatch(/^scrypt\$32768\$8\$1\$/)
    expect(password_hash).not.toContain('correct horse')
    server = await startServer({ dataDir: data.dir, latex: null, mailer, publicUrl: PUBLIC_URL })
  })

  it.each([
    ['a missing email', undefined, 'correct horse', 400],
    ['an invalid email', 'not-an-email', 'correct horse', 400],
    ['a short password', 'ada@example.com', 'short', 400],
  ])('rejects %s', async (_label, email, password, status) => {
    expect((await register(guest, email, password)).status).toBe(status)
  })

  it('refuses an email another account already has', async () => {
    await register(guest, 'ada@example.com', 'correct horse')
    const someoneElse = await signUp(url, 'Bob')
    expect((await register(someoneElse, 'ADA@example.com', 'another one')).status).toBe(409)
  })

  it('confirms the email with the link, once', async () => {
    await register(guest, 'ada@example.com', 'correct horse')
    const token = tokenFromMail('verify')

    expect((await api(url, 'POST', '/api/account/verify', { body: { token } })).status).toBe(200)
    expect((await api(url, 'GET', '/api/me', { as: guest })).body.account.emailVerified).toBe(true)
    expect((await api(url, 'POST', '/api/account/verify', { body: { token } })).status).toBe(400)
  })

  it('builds email links from the configured address, not the request', async () => {
    await api(url, 'POST', '/api/account/register', {
      as: guest,
      body: { email: 'ada@example.com', password: 'correct horse' },
      headers: { Host: 'evil.example' },
    })
    expect(mailer.sent[0].text).toContain(`${PUBLIC_URL}/verify?token=`)
    expect(mailer.sent[0].text).not.toContain('evil.example')
  })

  it('logs in on another browser with email and password', async () => {
    await register(guest, 'ada@example.com', 'correct horse')
    const response = await login('Ada@example.com', 'correct horse')

    expect(response.status).toBe(200)
    const otherBrowser = cookieOf(response)
    expect((await api(url, 'GET', '/api/me', { as: otherBrowser })).body.account.id).toBe(guest.account.id)
  })

  it('gives the same answer for a wrong password and an unknown email', async () => {
    await register(guest, 'ada@example.com', 'correct horse')
    const wrongPassword = await login('ada@example.com', 'wrong password')
    const unknownEmail = await login('nobody@example.com', 'correct horse')

    expect(wrongPassword.status).toBe(401)
    expect(unknownEmail.status).toBe(401)
    expect(wrongPassword.body).toEqual(unknownEmail.body)
  })

  it('limits password guesses for one email', async () => {
    await register(guest, 'ada@example.com', 'correct horse')
    for (let i = 0; i < 10; i++) await login('ada@example.com', `guess ${i}`)
    expect((await login('ada@example.com', 'correct horse')).status).toBe(429)
  })

  it('signs out one browser without signing out the others', async () => {
    await register(guest, 'ada@example.com', 'correct horse')
    const laptop = cookieOf(await login('ada@example.com', 'correct horse'))
    const phone = cookieOf(await login('ada@example.com', 'correct horse'))

    await api(url, 'DELETE', '/api/session', { as: laptop })
    expect((await api(url, 'GET', '/api/me', { as: laptop })).status).toBe(401)
    expect((await api(url, 'GET', '/api/me', { as: phone })).status).toBe(200)
  })

  it('resets a forgotten password and signs out every other session', async () => {
    await register(guest, 'ada@example.com', 'correct horse')
    const laptop = cookieOf(await login('ada@example.com', 'correct horse'))

    expect((await api(url, 'POST', '/api/account/forgot-password', { body: { email: 'ada@example.com' } })).status).toBe(200)
    const token = tokenFromMail('reset')
    const reset = await api(url, 'POST', '/api/account/reset-password', { body: { token, password: 'new password' } })
    expect(reset.status).toBe(200)

    expect((await login('ada@example.com', 'correct horse')).status).toBe(401)
    expect((await login('ada@example.com', 'new password')).status).toBe(200)
    expect((await api(url, 'GET', '/api/me', { as: laptop })).status).toBe(401)
    expect((await api(url, 'GET', '/api/me', { as: cookieOf(reset) })).body.account.emailVerified).toBe(true)
    expect((await api(url, 'POST', '/api/account/reset-password', { body: { token, password: 'again again' } })).status).toBe(400)
  })

  it('does not reveal whether an email has an account when asked for a reset', async () => {
    const unknown = await api(url, 'POST', '/api/account/forgot-password', { body: { email: 'nobody@example.com' } })
    expect(unknown.status).toBe(200)
    expect(unknown.body).toEqual({ sent: true })
    expect(mailer.sent).toHaveLength(0)
  })
})
