// Talking to the server about accounts and documents. The secret key itself
// lives in an HttpOnly cookie the browser sends automatically; this code never
// sees it, except when the person asks for their recovery code.

export interface Account {
  id: string
  displayName: string
  hasEmail: boolean
}

export interface Owner {
  id: string
  displayName: string
}

/** Mirrors handleDocumentInfo in server/src/app.ts. */
export interface DocInfo {
  id: string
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

/** Creates a document owned by the signed-in account and returns its ID. */
export async function createDocument(timeZone: string): Promise<string> {
  return (await request<{ id: string }>('POST', '/api/docs', { timeZone })).id
}

export async function fetchDocInfo(docId: string): Promise<DocInfo> {
  return request<DocInfo>('GET', `/api/docs/${docId}`)
}

// The three owner-only endpoints you are writing in server/src/owners.ts.

export async function makeOwner(docId: string, accountId: string): Promise<void> {
  await request('POST', `/api/docs/${docId}/owners`, { accountId })
}

export async function removeOwner(docId: string, accountId: string): Promise<void> {
  await request('DELETE', `/api/docs/${docId}/owners/${accountId}`)
}

export async function changeTimeZone(docId: string, timeZone: string): Promise<void> {
  await request('PATCH', `/api/docs/${docId}/settings`, { timeZone })
}

/** The browser's own time zone, e.g. "America/Toronto". */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}
