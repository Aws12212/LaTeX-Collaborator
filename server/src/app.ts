// HTTP + WebSocket front door.
//
//   WS   /ws/:docId                  real-time sync and presence
//   GET  /api/docs/:docId/events     compile status stream (Server-Sent Events)
//   GET  /api/docs/:docId/pdf        latest compiled PDF
//   POST /api/docs/:docId/compile    compile now instead of waiting for a pause
//   PUT  /api/docs/:docId/assets/*   upload a figure (PDF, PNG, JPEG)
//   DELETE /api/docs/:docId/assets/* remove a figure
//
//   POST /api/accounts               create a guest account (sets the key cookie)
//   GET  /api/me                     the signed-in account
//   PATCH /api/me                    change your display name
//   GET  /api/me/recovery-code       your sign-in code (secret key), to sign in elsewhere
//   POST /api/session                sign in with a sign-in code
//   DELETE /api/session              sign out of this browser
//   POST /api/account/register       add an email and password to your account
//   POST /api/account/login          log in with email and password
//   POST /api/account/verify         confirm an email (link from an email)
//   POST /api/account/resend-verification
//   POST /api/account/forgot-password  email a password reset link
//   POST /api/account/reset-password   set a new password (link from an email)
//
//   POST /api/docs                   create a document you own
//   GET  /api/docs/:docId            its owners and settings
//   POST /api/docs/:docId/owners             make someone an owner   (owners.ts)
//   DELETE /api/docs/:docId/owners/:account  remove an owner         (owners.ts)
//   PATCH /api/docs/:docId/settings          change settings         (owners.ts)
//
//   GET  /api/docs/:docId/versions                 version history
//   POST /api/docs/:docId/versions                 save a named checkpoint
//   POST /api/docs/:docId/versions/:id/restore     restore a version
//   PATCH /api/docs/:docId/versions/:id            pin or unpin (owners)
//   DELETE /api/docs/:docId/versions/:id           delete a checkpoint (owners)
//   GET  /api/docs/:docId/members                  everyone who joined (owners)
//   POST /api/docs/:docId/members                  let someone in by ID (owners)
//   POST /api/docs/:docId/members/:id/block        remove someone (owners)
//   DELETE /api/docs/:docId/members/:id/block      let them back in (owners)
//   PATCH /api/docs/:docId/access                  lock or unlock (owners)
//
//   GET  /api/health
//   GET  /*                          the built web app, when `staticDir` is set
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import {
  fileKind,
  matchesFileType,
  MAX_ASSET_BYTES,
  normalizePath,
} from '../../shared/project.ts'
import { type Account, AccountStore, normalizeDisplayName, normalizeEmail } from './accounts.ts'
import { AssetLimitError, AssetStore } from './assets.ts'
import { LOCKED_CLOSE_CODE, REMOVED_CLOSE_CODE } from '../../shared/access.ts'
import { AttributionStore } from './attribution.ts'
import { diffVersions } from './changes.ts'
import { Compiler, type CompilerOptions } from './compiler.ts'
import { openDatabase } from './db.ts'
import { DEFAULT_TIME_ZONE, DocumentStore, isValidTimeZone } from './documents.ts'
import {
  clientAddress,
  HttpError,
  isHttps,
  parseCookies,
  readBody,
  readJson,
  type RouteResult,
  sendJson,
  serializeCookie,
} from './http.ts'
import { DailySaver } from './history.ts'
import { LogMailer, type Mailer } from './mailer.ts'
import { accessOf, block, isLocked, letIn, listMembers, recordVisit, setLocked } from './members.ts'
import { hashPassword, passwordProblem, verifyAgainstNothing, verifyPassword } from './passwords.ts'
import { detectLatex, type LatexEngine, type ProjectSnapshot } from './latex.ts'
import {
  handleAddOwner,
  handleRemoveOwner,
  handleUpdateSettings,
  isOwner,
  type OwnerRouteContext,
} from './owners.ts'
import {
  addCheckpoint,
  deleteCheckpoint,
  getVersionState,
  listVersions,
  MAX_CHECKPOINTS,
  MAX_DAILY_SAVES,
  setPinned,
} from './versions.ts'
import { RateLimiter } from './rateLimit.ts'
import { RoomManager } from './rooms.ts'
import { DocStore } from './store.ts'

export interface ServerOptions {
  port?: number
  host?: string
  dataDir: string
  /** Directory holding the built web app; omit in development (Vite serves it). */
  staticDir?: string
  saveDebounceMs?: number
  compileDebounceMs?: number
  /** Override LaTeX detection: an engine, or null to disable compiling. */
  latex?: LatexEngine | null
  compile?: CompilerOptions['compile']
  /** True behind Fly.io's proxy, so the visitor's real address is used. */
  trustProxy?: boolean
  /** How many accounts one network address may create per hour. */
  accountsPerHour?: number
  /** Sends account emails; defaults to printing them to the log. */
  mailer?: Mailer
  /**
   * The site's address, for links in emails, e.g. https://collab-tex.fly.dev.
   * Configured, never taken from the request: the Host header is chosen by
   * whoever sends the request, so a reset link built from it could point to
   * an attacker's site.
   */
  publicUrl?: string
  /** At most one daily-save write per document per this many ms. */
  dailySaveIntervalMs?: number
}

export interface RunningServer {
  port: number
  latexAvailable: boolean
  close(): Promise<void>
}

const DOC_ID = '[A-Za-z0-9_-]{1,64}'
const WS_ROUTE = new RegExp(`^/ws/(${DOC_ID})$`)
const API_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/(events|pdf|compile)$`)
const ASSET_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/assets/(.+)$`)
const DOC_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})$`)
const OWNERS_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/owners$`)
const OWNER_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/owners/([a-z0-9]{1,64})$`)
const SETTINGS_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/settings$`)
const VERSIONS_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/versions$`)
const VERSION_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/versions/(\\d{1,15})$`)
const RESTORE_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/versions/(\\d{1,15})/restore$`)
const MEMBERS_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/members$`)
const BLOCK_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/members/([a-z0-9]{1,64})/block$`)
const ACCESS_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/access$`)
const CHANGES_ROUTE = new RegExp(`^/api/docs/(${DOC_ID})/versions/(\\d{1,15})/changes$`)
const MAX_CHECKPOINT_NAME = 60
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024

/** The cookie holding the visitor's secret key. */
const KEY_COOKIE = 'collab_tex_key'
const KEY_COOKIE_MAX_AGE = 10 * 365 * 24 * 60 * 60 // ten years
const HOUR = 60 * 60 * 1000

function decodePath(encoded: string): string | null {
  try {
    return normalizePath(decodeURIComponent(encoded))
  } catch {
    return null // malformed percent-encoding
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const engine = options.latex === undefined ? await detectLatex() : options.latex
  if (engine?.distribution === 'miktex') {
    console.warn(
      'Using MiKTeX: documents can read files outside their project folder. ' +
        'Fine for local development; deploy with TeX Live instead.',
    )
  }
  const compiler = new Compiler(engine, {
    buildDir: path.join(options.dataDir, 'build'),
    debounceMs: options.compileDebounceMs,
    compile: options.compile,
  })
  const assets = new AssetStore(options.dataDir)
  mkdirSync(options.dataDir, { recursive: true })
  const db = openDatabase(path.join(options.dataDir, 'app.db'))
  const accounts = new AccountStore(db)
  const documents = new DocumentStore(db)
  const trustProxy = options.trustProxy ?? false
  const accountLimiter = new RateLimiter(options.accountsPerHour ?? 30, HOUR)
  const signInLimiter = new RateLimiter(30, HOUR)
  // Password guessing: limited per network address and, separately, per email
  // (so guesses spread over many addresses still hit a limit).
  const loginLimiter = new RateLimiter(20, 15 * 60 * 1000)
  const loginPerEmailLimiter = new RateLimiter(10, 15 * 60 * 1000)
  const mailLimiter = new RateLimiter(10, HOUR)
  const mailer = options.mailer ?? new LogMailer()
  const publicUrl = (options.publicUrl ?? 'http://localhost:5173').replace(/\/+$/, '')
  const documentLimiter = new RateLimiter(120, HOUR)
  const dailySaver = new DailySaver(db, documents, options.dailySaveIntervalMs)
  const attribution = new AttributionStore(db)
  const rooms: RoomManager = new RoomManager(new DocStore(options.dataDir), {
    saveDebounceMs: options.saveDebounceMs,
    onChange: (room) => compiler.request(room.id, snapshot(room.id)),
    // Compile straight away for the first person in; a no-op if the PDF is current.
    onJoin: (room) => compiler.request(room.id, snapshot(room.id), 0),
    onEdits: (id, edits) => attribution.record(id, edits),
    onSaved: (id, state) => {
      // Who-did-what is written whenever the document is, so they match.
      attribution.flush(id)
      dailySaver.record(id, state)
    },
    onEvict: (id) => {
      attribution.flush(id)
      dailySaver.flush(id) // the last work before everyone left
      compiler.forget(id)
    },
  })

  /**
   * Reads a project's current contents at the moment a compile starts. It
   * goes through the room manager rather than holding on to a Room, because
   * the room may have been evicted and reloaded since the compile was queued.
   */
  function snapshot(id: string): () => Promise<ProjectSnapshot> {
    return () =>
      rooms.withRoom(id, async (room) => ({
        texts: room.textFiles(),
        assets: await assets.list(id),
      }))
  }

  /** Open compile-status streams, and whose they are (so a removed person's can be ended). */
  const eventStreams = new Map<ServerResponse, { docId: string; accountId: string | null }>()

  function handleEvents(id: string, req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    eventStreams.set(res, { docId: id, accountId: callerOf(req)?.id ?? null })
    const unsubscribe = compiler.subscribe(id, (status) => {
      res.write(`data: ${JSON.stringify(status)}\n\n`)
    })
    // Comment lines keep proxies from closing an idle stream.
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 25_000)
    req.on('close', () => {
      clearInterval(keepAlive)
      unsubscribe()
      eventStreams.delete(res)
      // While the room is loaded its eviction does the cleanup instead.
      if (!rooms.isLoaded(id)) compiler.forget(id)
    })
  }

  function handlePdf(id: string, res: ServerResponse): void {
    const pdf = compiler.pdf(id)
    if (!pdf) {
      sendJson(res, 404, { error: 'No PDF has been compiled for this document yet' })
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': pdf.length,
      'Cache-Control': 'no-store',
    })
    res.end(pdf)
  }

  async function handleCompile(id: string, res: ServerResponse): Promise<void> {
    if (!compiler.available) {
      sendJson(res, 503, { error: 'LaTeX is not installed on the server' })
      return
    }
    compiler.request(id, snapshot(id), 0)
    sendJson(res, 202, { accepted: true })
  }

  async function handleAssetUpload(
    id: string,
    encodedPath: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const projectPath = decodePath(encodedPath)
    if (!projectPath || fileKind(projectPath) !== 'asset') {
      sendJson(res, 400, { error: 'Only PDF, PNG and JPEG files with simple names can be uploaded' })
      return
    }
    const data = await readBody(req, MAX_ASSET_BYTES)
    if (!data) {
      const limitMb = Math.round(MAX_ASSET_BYTES / 1024 / 1024)
      sendJson(res, 413, { error: `Files are limited to ${limitMb} MB each` })
      return
    }
    // Check the content, not just the name: a ".pdf" that is not a PDF would
    // only produce a confusing TeX error later.
    if (!matchesFileType(projectPath, data)) {
      sendJson(res, 415, { error: 'The file contents do not match its extension' })
      return
    }
    try {
      const asset = await assets.put(id, projectPath, data)
      // Recording it in the shared document tells every client about the new
      // file and, being a document change, triggers a recompile.
      await rooms.withRoom(id, (room) => room.setAsset(projectPath, { size: asset.size }))
      sendJson(res, 200, { path: projectPath, size: asset.size })
    } catch (err) {
      if (!(err instanceof AssetLimitError)) throw err
      sendJson(res, 413, { error: err.message })
    }
  }

  async function handleAssetDelete(id: string, encodedPath: string, res: ServerResponse): Promise<void> {
    const projectPath = decodePath(encodedPath)
    if (!projectPath || fileKind(projectPath) !== 'asset') {
      sendJson(res, 400, { error: 'Not a valid file path' })
      return
    }
    const existed = await assets.delete(id, projectPath)
    await rooms.withRoom(id, (room) => room.deleteAsset(projectPath))
    sendJson(res, existed ? 200 : 404, existed ? { deleted: projectPath } : { error: 'Not found' })
  }

  // --- Accounts --------------------------------------------------------------

  function cookieKey(req: IncomingMessage): string | undefined {
    return parseCookies(req.headers.cookie).get(KEY_COOKIE)
  }

  /** The account making this request, or null if it carries no valid key. */
  function callerOf(req: IncomingMessage): Account | null {
    return accounts.authenticate(cookieKey(req))
  }

  function requireCaller(req: IncomingMessage): Account {
    const caller = callerOf(req)
    if (!caller) throw new HttpError(401, 'You need an account to do that')
    return caller
  }

  function keyCookie(req: IncomingMessage, key: string): Record<string, string> {
    return {
      'Set-Cookie': serializeCookie(KEY_COOKIE, key, {
        maxAgeSeconds: KEY_COOKIE_MAX_AGE,
        secure: isHttps(req),
      }),
    }
  }

  function rateLimit(limiter: RateLimiter, req: IncomingMessage): void {
    if (!limiter.allow(clientAddress(req, trustProxy))) {
      throw new HttpError(429, 'Too many requests from your network; try again later')
    }
  }

  async function handleCreateAccount(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A browser that already has an account keeps it.
    const existing = callerOf(req)
    if (existing) {
      sendJson(res, 200, { account: existing })
      return
    }
    rateLimit(accountLimiter, req)
    const body = (await readJson(req)) as { displayName?: unknown }
    const displayName = typeof body?.displayName === 'string' ? body.displayName : null
    const { account, key } = accounts.create(displayName)
    sendJson(res, 201, { account }, keyCookie(req, key))
  }

  async function handleRename(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = requireCaller(req)
    const body = (await readJson(req)) as { displayName?: unknown }
    const account = accounts.rename(caller.id, body?.displayName)
    if (!account) throw new HttpError(400, 'Choose a name of 1 to 32 characters')
    sendJson(res, 200, { account })
  }

  // The key lives in an HttpOnly cookie that page scripts cannot read, so the
  // page asks the server for it when the person wants their recovery code.
  // Only a request already carrying the key gets it back.
  function handleRecoveryCode(req: IncomingMessage, res: ServerResponse): void {
    requireCaller(req)
    sendJson(res, 200, { code: cookieKey(req) })
  }

  async function handleSignIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    rateLimit(signInLimiter, req)
    const body = (await readJson(req)) as { code?: unknown }
    const code = typeof body?.code === 'string' ? body.code.trim() : ''
    const account = accounts.authenticate(code)
    if (!account) throw new HttpError(401, 'That sign-in code is not valid')
    sendJson(res, 200, { account }, keyCookie(req, code))
  }

  // Signing out only makes this browser forget the key: the account still
  // exists, and its sign-in code still works on any device.
  function handleSignOut(req: IncomingMessage, res: ServerResponse): void {
    // An email login is a session: end it, so its key stops working.
    accounts.deleteSession(cookieKey(req))
    const expired = serializeCookie(KEY_COOKIE, '', { maxAgeSeconds: 0, secure: isHttps(req) })
    sendJson(res, 200, { signedOut: true }, { 'Set-Cookie': expired })
  }

  // --- Email and password ------------------------------------------------------

  const DAY = 24 * HOUR

  async function sendVerification(accountId: string, email: string): Promise<void> {
    const token = accounts.createEmailToken(accountId, 'verify', email, 2 * DAY)
    await mailer.send({
      to: email,
      subject: 'Confirm your email for collab-tex',
      text:
        `Confirm that this is your email address by opening this link:\n\n${publicUrl}/verify?token=${token}\n\n` +
        'The link works for 2 days. If you did not sign up for collab-tex, you can ignore this email.',
    })
  }

  /** Sends an email without letting a mail problem fail the request. */
  async function trySend(send: () => Promise<void>): Promise<boolean> {
    try {
      await send()
      return true
    } catch (err) {
      console.error('[mail] could not send:', err)
      return false
    }
  }

  // A guest adds an email and password, keeping their account and documents.
  async function handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = requireCaller(req)
    if (caller.hasEmail) throw new HttpError(409, 'This account already has an email')
    const body = (await readJson(req)) as { email?: unknown; password?: unknown }
    const email = normalizeEmail(body?.email)
    if (!email) throw new HttpError(400, 'Enter a valid email address')
    const problem = passwordProblem(body?.password)
    if (problem) throw new HttpError(400, problem)
    if (accounts.findByEmail(email)) {
      throw new HttpError(409, 'An account with this email already exists. Log in instead.')
    }
    const hash = await hashPassword(body.password as string)
    if (!accounts.setEmailAndPassword(caller.id, email, hash)) {
      throw new HttpError(409, 'An account with this email already exists. Log in instead.')
    }
    const emailSent = await trySend(() => sendVerification(caller.id, email))
    sendJson(res, 200, { account: accounts.get(caller.id), emailSent })
  }

  async function handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    rateLimit(loginLimiter, req)
    const body = (await readJson(req)) as { email?: unknown; password?: unknown }
    const email = normalizeEmail(body?.email)
    const password = typeof body?.password === 'string' ? body.password : ''
    if (!email || !password) throw new HttpError(400, 'Enter your email and password')
    if (!loginPerEmailLimiter.allow(`email:${email}`)) {
      throw new HttpError(429, 'Too many attempts for this email; try again in a few minutes')
    }

    const found = accounts.findByEmail(email)
    const correct = found?.passwordHash
      ? await verifyPassword(password, found.passwordHash)
      : await verifyAgainstNothing(password)
    // The same answer whether the email is unknown or the password wrong, so
    // nobody can use this form to find out who has an account.
    if (!found || !correct) throw new HttpError(401, 'Wrong email or password')

    const key = accounts.createSession(found.account.id)
    sendJson(res, 200, { account: found.account }, keyCookie(req, key))
  }

  async function handleVerify(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJson(req)) as { token?: unknown }
    const token = accounts.consumeEmailToken(body?.token, 'verify')
    if (!token || !accounts.markEmailVerified(token.accountId, token.email)) {
      throw new HttpError(400, 'This link has expired or was already used')
    }
    sendJson(res, 200, { verified: true })
  }

  async function handleResendVerification(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = requireCaller(req)
    if (!caller.email || caller.emailVerified) throw new HttpError(400, 'There is no email waiting to be confirmed')
    rateLimit(mailLimiter, req)
    if (!(await trySend(() => sendVerification(caller.id, caller.email!)))) {
      throw new HttpError(502, 'The email could not be sent; try again later')
    }
    sendJson(res, 200, { sent: true })
  }

  async function handleForgotPassword(req: IncomingMessage, res: ServerResponse): Promise<void> {
    rateLimit(mailLimiter, req)
    const body = (await readJson(req)) as { email?: unknown }
    const email = normalizeEmail(body?.email)
    if (!email) throw new HttpError(400, 'Enter a valid email address')
    const found = accounts.findByEmail(email)
    if (found) {
      const token = accounts.createEmailToken(found.account.id, 'reset', email, HOUR)
      await trySend(() =>
        mailer.send({
          to: email,
          subject: 'Reset your collab-tex password',
          text:
            `To choose a new password, open this link:\n\n${publicUrl}/reset?token=${token}\n\n` +
            'The link works for 1 hour. If you did not ask for this, you can ignore this email.',
        }),
      )
    }
    // Always the same answer, so this form cannot reveal who has an account.
    sendJson(res, 200, { sent: true })
  }

  async function handleResetPassword(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = (await readJson(req)) as { token?: unknown; password?: unknown }
    const problem = passwordProblem(body?.password)
    if (problem) throw new HttpError(400, problem)
    const token = accounts.consumeEmailToken(body?.token, 'reset')
    if (!token) throw new HttpError(400, 'This link has expired or was already used')

    accounts.setPassword(token.accountId, await hashPassword(body.password as string))
    // Opening the link proved they read that inbox.
    accounts.markEmailVerified(token.accountId, token.email)
    // Whoever knew the old password is signed out everywhere; this browser is signed in.
    accounts.deleteAllSessions(token.accountId)
    const key = accounts.createSession(token.accountId)
    sendJson(res, 200, { account: accounts.get(token.accountId) }, keyCookie(req, key))
  }

  // --- Documents with owners -------------------------------------------------

  async function handleCreateDocument(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = requireCaller(req)
    rateLimit(documentLimiter, req)
    const body = (await readJson(req)) as { timeZone?: unknown }
    const timeZone = isValidTimeZone(body?.timeZone) ? body.timeZone : DEFAULT_TIME_ZONE
    const document = documents.create(caller.id, timeZone)
    sendJson(res, 201, { id: document.id, timeZone: document.timeZone })
  }

  function handleDocumentInfo(id: string, req: IncomingMessage, res: ServerResponse): void {
    const document = documents.get(id)
    const caller = callerOf(req)
    const access = accessOf(db, id, caller?.id ?? null)
    if (access !== 'open') {
      // Say only why they cannot come in, nothing about the document.
      sendJson(res, 200, { id, access, hasOwners: true, timeZone: null, owners: [], youAreOwner: false, locked: false })
      return
    }
    const owners = document ? documents.listOwners(id) : []
    sendJson(res, 200, {
      id,
      access,
      // False for documents opened by link before accounts existed.
      hasOwners: document !== null,
      timeZone: document?.timeZone ?? null,
      owners,
      youAreOwner: caller !== null && owners.some((owner) => owner.id === caller.id),
      locked: isLocked(db, id),
    })
  }

  // --- Who may open a document (members.ts) -----------------------------------

  /** Throws 403 unless the caller may open the document. */
  function requireAccess(id: string, req: IncomingMessage): void {
    const access = accessOf(db, id, callerOf(req)?.id ?? null)
    if (access === 'removed') throw new HttpError(403, 'An owner removed you from this document')
    if (access === 'locked') throw new HttpError(403, 'This document is locked; ask an owner to let you in')
  }

  /** Disconnects an account from a document right now: its editor and its status stream. */
  function kickOut(id: string, accountId: string, code: number, reason: string): void {
    if (rooms.isLoaded(id)) void rooms.withRoom(id, (room) => room.kick(accountId, code, reason))
    for (const [res, stream] of eventStreams) {
      if (stream.docId === id && stream.accountId === accountId) res.end()
    }
  }

  function handleListMembers(id: string, req: IncomingMessage, res: ServerResponse): void {
    requireOwnerOf(id, req)
    sendJson(res, 200, { members: listMembers(db, id), locked: isLocked(db, id) })
  }

  // Lets someone in by account ID: for a locked document, or after removing them.
  async function handleLetIn(id: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireOwnerOf(id, req)
    const body = (await readJson(req)) as { accountId?: unknown }
    const accountId = typeof body?.accountId === 'string' ? body.accountId.trim().toLowerCase() : ''
    if (!accounts.get(accountId)) throw new HttpError(400, 'There is no account with that ID')
    letIn(db, id, accountId)
    await signalChanged(id)
    sendJson(res, 200, { members: listMembers(db, id) })
  }

  async function handleBlock(id: string, accountId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = requireOwnerOf(id, req)
    if (!accounts.get(accountId)) throw new HttpError(404, 'There is no account with that ID')
    if (block(db, id, accountId, caller.id) === 'owner') {
      throw new HttpError(409, 'Owners cannot be removed; take away their ownership first')
    }
    kickOut(id, accountId, REMOVED_CLOSE_CODE, 'removed by an owner')
    await signalChanged(id)
    sendJson(res, 200, { members: listMembers(db, id) })
  }

  async function handleUnblock(id: string, accountId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireOwnerOf(id, req)
    letIn(db, id, accountId)
    await signalChanged(id)
    sendJson(res, 200, { members: listMembers(db, id) })
  }

  async function handleSetAccess(id: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireOwnerOf(id, req)
    const body = (await readJson(req)) as { locked?: unknown }
    if (typeof body?.locked !== 'boolean') throw new HttpError(400, 'Say whether the document is locked')
    setLocked(db, id, body.locked)
    await signalChanged(id)
    sendJson(res, 200, { locked: body.locked })
  }

  function ownerContext(id: string, req: IncomingMessage): OwnerRouteContext {
    return {
      db,
      accounts,
      documents,
      caller: callerOf(req),
      readJson: () => readJson(req),
      notifyChanged: () => rooms.withRoom(id, (room) => room.signalInfoChanged()),
    }
  }

  function sendResult(res: ServerResponse, result: RouteResult): void {
    sendJson(res, result.status, result.body)
  }

  // --- Version history -------------------------------------------------------

  /** Signed in, and the document has a record (only those have history). */
  function requireHistory(id: string, req: IncomingMessage): Account {
    const caller = requireCaller(req)
    if (!documents.get(id)) throw new HttpError(404, 'This document has no version history')
    requireAccess(id, req)
    return caller
  }

  function requireOwnerOf(id: string, req: IncomingMessage): Account {
    const caller = requireHistory(id, req)
    if (!isOwner(db, id, caller.id)) throw new HttpError(403, 'Only owners can do that')
    return caller
  }

  /** Tells open browsers to refresh owners, settings and versions. */
  function signalChanged(id: string): Promise<void> {
    return rooms.withRoom(id, (room) => room.signalInfoChanged())
  }

  function handleListVersions(id: string, req: IncomingMessage, res: ServerResponse): void {
    const caller = requireHistory(id, req)
    sendJson(res, 200, {
      versions: listVersions(db, id),
      limits: { daily: MAX_DAILY_SAVES, checkpoints: MAX_CHECKPOINTS },
      canManage: isOwner(db, id, caller.id),
    })
  }

  async function handleSaveCheckpoint(id: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = requireHistory(id, req)
    const body = (await readJson(req)) as { name?: unknown }
    const name = normalizeDisplayName(body?.name, MAX_CHECKPOINT_NAME)
    if (!name) throw new HttpError(400, 'Give the version a name')
    const state = await rooms.withRoom(id, (room) => room.encodeState())
    const result = addCheckpoint(db, id, name, caller.id, state, Date.now())
    if (result === 'all-pinned') {
      throw new HttpError(409, 'Every saved version is pinned; an owner must unpin or delete one first')
    }
    await signalChanged(id)
    sendJson(res, 201, result)
  }

  async function handleChanges(id: string, versionId: number, req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireHistory(id, req)
    const versions = listVersions(db, id) // newest first
    const index = versions.findIndex((v) => v.id === versionId)
    const state = getVersionState(db, id, versionId)
    if (index < 0 || !state) throw new HttpError(404, 'There is no such version')

    // Compared with the previous version of the same kind: a checkpoint with
    // the checkpoint before it, a day with the day before. (Today's daily save
    // keeps moving as people work, so it would make a shifting comparison for
    // a checkpoint.) The oldest of its kind is compared with nothing.
    const kind = versions[index].kind
    const base = versions.slice(index + 1).find((v) => v.kind === kind) ?? null
    const baseState = base ? getVersionState(db, id, base.id) : null
    const changes = diffVersions(baseState, state, attribution.authorsOf(id))

    const nameOf = (accountId: string | null) =>
      accountId === null ? null : (accounts.get(accountId)?.displayName ?? 'Deleted account')
    sendJson(res, 200, {
      base: base && { id: base.id, kind: base.kind, day: base.day, name: base.name, savedAt: base.savedAt },
      authors: [...changes.byAuthor].map(([accountId, totals]) => ({ id: accountId, name: nameOf(accountId), ...totals })),
      files: changes.files,
    })
  }

  async function handleRestore(id: string, versionId: number, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = requireHistory(id, req)
    const version = listVersions(db, id).find((v) => v.id === versionId)
    const state = getVersionState(db, id, versionId)
    if (!version || !state) throw new HttpError(404, 'There is no such version')

    const label = version.kind === 'daily' ? version.day! : `“${version.name}”`
    await rooms.withRoom(id, (room) => {
      // A safety net first: the current text, so this restore can be undone.
      const backup = addCheckpoint(db, id, `Before restoring ${label}`, null, room.encodeState(), Date.now())
      if (backup === 'all-pinned') {
        throw new HttpError(409, 'Every saved version is pinned, so the current text cannot be kept; unpin one first')
      }
      room.restoreTextFiles(state, caller.id) // the restore counts as their edit
      room.signalInfoChanged()
    })
    sendJson(res, 200, { restored: versionId })
  }

  async function handleUpdateVersion(id: string, versionId: number, req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireOwnerOf(id, req)
    const body = (await readJson(req)) as { pinned?: unknown }
    if (typeof body?.pinned !== 'boolean') throw new HttpError(400, 'Say whether to pin it: { "pinned": true }')
    if (!setPinned(db, id, versionId, body.pinned)) throw new HttpError(404, 'There is no such saved version')
    await signalChanged(id)
    sendJson(res, 200, { id: versionId, pinned: body.pinned })
  }

  async function handleDeleteVersion(id: string, versionId: number, req: IncomingMessage, res: ServerResponse): Promise<void> {
    requireOwnerOf(id, req)
    if (!deleteCheckpoint(db, id, versionId)) throw new HttpError(404, 'There is no such saved version')
    await signalChanged(id)
    sendJson(res, 200, { deleted: versionId })
  }

  async function handleStatic(pathname: string, res: ServerResponse): Promise<void> {
    const root = path.resolve(options.staticDir!)
    let file = path.resolve(root, `.${decodeURIComponent(pathname)}`)
    // Refuse anything that resolves outside the web root.
    if (file !== root && !file.startsWith(root + path.sep)) {
      sendJson(res, 403, { error: 'Forbidden' })
      return
    }
    // Paths without an extension are app routes (e.g. /d/abc): serve the app shell.
    if (!path.extname(file)) file = path.join(root, 'index.html')
    try {
      const body = await readFile(file)
      const type = CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream'
      const hashed = file.includes(`${path.sep}assets${path.sep}`)
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      })
      res.end(body)
    } catch {
      sendJson(res, 404, { error: 'Not found' })
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost')

    if (pathname === '/api/health') {
      sendJson(res, 200, { ok: true, latex: compiler.available })
      return
    }

    if (pathname === '/api/accounts' && req.method === 'POST') return handleCreateAccount(req, res)
    if (pathname === '/api/me' && req.method === 'GET') {
      sendJson(res, 200, { account: requireCaller(req) })
      return
    }
    if (pathname === '/api/me' && req.method === 'PATCH') return handleRename(req, res)
    if (pathname === '/api/me/recovery-code' && req.method === 'GET') return handleRecoveryCode(req, res)
    if (pathname === '/api/session' && req.method === 'POST') return handleSignIn(req, res)
    if (pathname === '/api/session' && req.method === 'DELETE') return handleSignOut(req, res)
    if (req.method === 'POST') {
      if (pathname === '/api/account/register') return handleRegister(req, res)
      if (pathname === '/api/account/login') return handleLogin(req, res)
      if (pathname === '/api/account/verify') return handleVerify(req, res)
      if (pathname === '/api/account/resend-verification') return handleResendVerification(req, res)
      if (pathname === '/api/account/forgot-password') return handleForgotPassword(req, res)
      if (pathname === '/api/account/reset-password') return handleResetPassword(req, res)
    }
    if (pathname === '/api/docs' && req.method === 'POST') return handleCreateDocument(req, res)

    const doc = DOC_ROUTE.exec(pathname)
    if (doc && req.method === 'GET') return handleDocumentInfo(doc[1], req, res)

    const owners = OWNERS_ROUTE.exec(pathname)
    if (owners && req.method === 'POST') {
      return sendResult(res, await handleAddOwner(ownerContext(owners[1], req), owners[1]))
    }
    const owner = OWNER_ROUTE.exec(pathname)
    if (owner && req.method === 'DELETE') {
      return sendResult(res, await handleRemoveOwner(ownerContext(owner[1], req), owner[1], owner[2]))
    }
    const settings = SETTINGS_ROUTE.exec(pathname)
    if (settings && req.method === 'PATCH') {
      return sendResult(res, await handleUpdateSettings(ownerContext(settings[1], req), settings[1]))
    }

    const versions = VERSIONS_ROUTE.exec(pathname)
    if (versions && req.method === 'GET') return handleListVersions(versions[1], req, res)
    if (versions && req.method === 'POST') return handleSaveCheckpoint(versions[1], req, res)
    const version = VERSION_ROUTE.exec(pathname)
    if (version && req.method === 'PATCH') return handleUpdateVersion(version[1], Number(version[2]), req, res)
    if (version && req.method === 'DELETE') return handleDeleteVersion(version[1], Number(version[2]), req, res)
    const restore = RESTORE_ROUTE.exec(pathname)
    if (restore && req.method === 'POST') return handleRestore(restore[1], Number(restore[2]), req, res)
    const changesMatch = CHANGES_ROUTE.exec(pathname)
    if (changesMatch && req.method === 'GET') {
      return handleChanges(changesMatch[1], Number(changesMatch[2]), req, res)
    }

    const members = MEMBERS_ROUTE.exec(pathname)
    if (members && req.method === 'GET') return handleListMembers(members[1], req, res)
    if (members && req.method === 'POST') return handleLetIn(members[1], req, res)
    const blockMatch = BLOCK_ROUTE.exec(pathname)
    if (blockMatch && req.method === 'POST') return handleBlock(blockMatch[1], blockMatch[2], req, res)
    if (blockMatch && req.method === 'DELETE') return handleUnblock(blockMatch[1], blockMatch[2], req, res)
    const accessMatch = ACCESS_ROUTE.exec(pathname)
    if (accessMatch && req.method === 'PATCH') return handleSetAccess(accessMatch[1], req, res)

    if (doc || owners || owner || settings || versions || version || restore || members || blockMatch || accessMatch) {
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }

    const api = API_ROUTE.exec(pathname)
    if (api) {
      const [, id, action] = api
      requireAccess(id, req)
      if (action === 'events' && req.method === 'GET') return handleEvents(id, req, res)
      if (action === 'pdf' && req.method === 'GET') return handlePdf(id, res)
      if (action === 'compile' && req.method === 'POST') return handleCompile(id, res)
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }

    const asset = ASSET_ROUTE.exec(pathname)
    if (asset) {
      const [, id, encodedPath] = asset
      requireAccess(id, req)
      if (req.method === 'PUT') return handleAssetUpload(id, encodedPath, req, res)
      if (req.method === 'DELETE') return handleAssetDelete(id, encodedPath, res)
      sendJson(res, 405, { error: 'Method not allowed' })
      return
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    if (options.staticDir && req.method === 'GET') return handleStatic(pathname, res)
    sendJson(res, 404, { error: 'Not found' })
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (err instanceof HttpError && !res.headersSent) {
        sendJson(res, err.status, { error: err.message })
        return
      }
      console.error('[http] request failed:', err)
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' })
      else res.end()
    })
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES })
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost')
    const match = WS_ROUTE.exec(pathname)
    if (!match) {
      socket.destroy()
      return
    }
    // The browser sends its cookie with the WebSocket request too, so we know
    // whose edits arrive on this connection.
    const docId = match[1]
    const accountId = callerOf(req)?.id ?? null
    const access = accessOf(db, docId, accountId)
    wss.handleUpgrade(req, socket, head, (ws) => {
      // Refused after the upgrade, not before: only then can the browser read
      // the close code and say why, instead of retrying forever.
      if (access === 'removed') return ws.close(REMOVED_CLOSE_CODE, 'removed by an owner')
      if (access === 'locked') return ws.close(LOCKED_CLOSE_CODE, 'document locked')
      if (accountId) recordVisit(db, docId, accountId)
      rooms.join(docId, ws, accountId).catch((err) => {
        console.error(`[ws] could not join ${docId}:`, err)
        ws.close(1011, 'could not open document')
      })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve)
  })

  return {
    port: (server.address() as AddressInfo).port,
    latexAvailable: compiler.available,
    async close() {
      for (const res of eventStreams.keys()) res.end()
      for (const ws of wss.clients) ws.terminate()
      await rooms.close()
      attribution.flushAll()
      dailySaver.flushAll()
      compiler.close()
      db.close()
      wss.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
