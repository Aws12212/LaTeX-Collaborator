// Talking to the server about accounts and documents. The secret key itself
// lives in an HttpOnly cookie the browser sends automatically; this code never
// sees it, except when the person asks for their recovery code.

export interface Account {
  id: string
  displayName: string
  hasEmail: boolean
  email: string | null
  emailVerified: boolean
}

export interface Owner {
  id: string
  displayName: string
}

/** Mirrors handleDocumentInfo in server/src/app.ts. */
export interface DocInfo {
  id: string
  /** Whether you may open it: 'removed' by an owner, or 'locked' to non-members. */
  access: 'open' | 'removed' | 'locked'
  /** Locked documents open only for their members. */
  locked: boolean
  hasOwners: boolean
  timeZone: string | null
  owners: Owner[]
  youAreOwner: boolean
}

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = (await response.json().catch(() => null)) as { error?: string } | null
  if (!response.ok) {
    throw new ApiError(response.status, data?.error ?? `Request failed (${response.status})`)
  }
  return data as T
}

/** The signed-in account; makes a guest account on a browser's first visit. */
export async function ensureAccount(suggestedName?: string): Promise<Account> {
  try {
    return (await request<{ account: Account }>('GET', '/api/me')).account
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 401) throw err
  }
  const body = suggestedName ? { displayName: suggestedName } : {}
  return (await request<{ account: Account }>('POST', '/api/accounts', body)).account
}

export async function renameAccount(displayName: string): Promise<Account> {
  return (await request<{ account: Account }>('PATCH', '/api/me', { displayName })).account
}

export async function fetchRecoveryCode(): Promise<string> {
  return (await request<{ code: string }>('GET', '/api/me/recovery-code')).code
}

export async function signInWithCode(code: string): Promise<Account> {
  return (await request<{ account: Account }>('POST', '/api/session', { code })).account
}

/** Makes this browser forget the account. Its sign-in code still works. */
export async function signOut(): Promise<void> {
  await request('DELETE', '/api/session')
}

// --- Email and password ------------------------------------------------------

/** Adds an email and password to this (guest) account. */
export async function registerEmail(email: string, password: string): Promise<{ account: Account; emailSent: boolean }> {
  return request('POST', '/api/account/register', { email, password })
}

export async function logIn(email: string, password: string): Promise<Account> {
  return (await request<{ account: Account }>('POST', '/api/account/login', { email, password })).account
}

export async function verifyEmail(token: string): Promise<void> {
  await request('POST', '/api/account/verify', { token })
}

export async function resendVerification(): Promise<void> {
  await request('POST', '/api/account/resend-verification')
}

export async function forgotPassword(email: string): Promise<void> {
  await request('POST', '/api/account/forgot-password', { email })
}

export async function resetPassword(token: string, password: string): Promise<void> {
  await request('POST', '/api/account/reset-password', { token, password })
}

/** Creates a document owned by the signed-in account and returns its ID. */
export async function createDocument(timeZone: string): Promise<string> {
  return (await request<{ id: string }>('POST', '/api/docs', { timeZone })).id
}

export async function fetchDocInfo(docId: string): Promise<DocInfo> {
  return request<DocInfo>('GET', `/api/docs/${docId}`)
}

// The three owner-only endpoints you are writing in server/src/owners.ts.

// --- Members: removing people, locking, letting people in -------------------

export interface Member {
  id: string
  displayName: string
  isOwner: boolean
  joinedAt: number
  lastSeenAt: number | null
  blocked: boolean
}

export async function fetchMembers(docId: string): Promise<{ members: Member[]; locked: boolean }> {
  return request('GET', `/api/docs/${docId}/members`)
}

/** Removes someone: they are disconnected now and cannot come back until let in. */
export async function removeMember(docId: string, accountId: string): Promise<void> {
  await request('POST', `/api/docs/${docId}/members/${accountId}/block`)
}

/** Lets a removed person back in. */
export async function unblockMember(docId: string, accountId: string): Promise<void> {
  await request('DELETE', `/api/docs/${docId}/members/${accountId}/block`)
}

/** Lets someone into a locked document by their account ID. */
export async function letInMember(docId: string, accountId: string): Promise<void> {
  await request('POST', `/api/docs/${docId}/members`, { accountId })
}

export async function setLocked(docId: string, locked: boolean): Promise<void> {
  await request('PATCH', `/api/docs/${docId}/access`, { locked })
}

export async function makeOwner(docId: string, accountId: string): Promise<void> {
  await request('POST', `/api/docs/${docId}/owners`, { accountId })
}

export async function removeOwner(docId: string, accountId: string): Promise<void> {
  await request('DELETE', `/api/docs/${docId}/owners/${accountId}`)
}

export async function changeTimeZone(docId: string, timeZone: string): Promise<void> {
  await request('PATCH', `/api/docs/${docId}/settings`, { timeZone })
}

// --- Version history ---------------------------------------------------------

/** Mirrors VersionSummary in server/src/versions.ts. */
export interface Version {
  id: number
  kind: 'daily' | 'checkpoint'
  day: string | null
  name: string | null
  createdBy: { id: string; displayName: string } | null
  savedAt: number
  pinned: boolean
}

export interface VersionList {
  versions: Version[]
  limits: { daily: number; checkpoints: number }
  canManage: boolean
}

export async function fetchVersions(docId: string): Promise<VersionList> {
  return request<VersionList>('GET', `/api/docs/${docId}/versions`)
}

export async function saveVersion(docId: string, name: string): Promise<{ id: number; removed: string | null }> {
  return request('POST', `/api/docs/${docId}/versions`, { name })
}

export async function restoreVersion(docId: string, versionId: number): Promise<void> {
  await request('POST', `/api/docs/${docId}/versions/${versionId}/restore`)
}

export async function pinVersion(docId: string, versionId: number, pinned: boolean): Promise<void> {
  await request('PATCH', `/api/docs/${docId}/versions/${versionId}`, { pinned })
}

export async function deleteVersion(docId: string, versionId: number): Promise<void> {
  await request('DELETE', `/api/docs/${docId}/versions/${versionId}`)
}

/** Mirrors Segment in server/src/changes.ts. */
export type ChangeSegment =
  | { type: 'same'; text: string }
  | { type: 'added' | 'removed'; text: string; author: string | null }
  | { type: 'skip'; lines: number }

export interface VersionChanges {
  /** The version these changes are measured from; null for the oldest. */
  base: { id: number; kind: 'daily' | 'checkpoint'; day: string | null; name: string | null; savedAt: number } | null
  authors: { id: string | null; name: string | null; added: number; removed: number }[]
  files: { path: string; status: 'added' | 'removed' | 'changed'; segments: ChangeSegment[]; added: number; removed: number }[]
}

export async function fetchChanges(docId: string, versionId: number): Promise<VersionChanges> {
  return request<VersionChanges>('GET', `/api/docs/${docId}/versions/${versionId}/changes`)
}

/** The browser's own time zone, e.g. "America/Toronto". */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}
