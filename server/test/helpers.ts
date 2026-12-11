import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { WebsocketProvider } from 'y-websocket'
import * as Y from 'yjs'
import { ASSETS_KEY, type AssetInfo, FILES_KEY, MAIN_FILE } from '../../shared/project.ts'
import type { ProjectSnapshot } from '../src/latex.ts'

export interface TestClient {
  doc: Y.Doc
  /** The shared text of main.tex. Only available once the client has synced. */
  readonly text: Y.Text
  files: Y.Map<Y.Text>
  assets: Y.Map<AssetInfo>
  provider: WebsocketProvider
  close(): void
}

/** A project with the given main.tex and nothing else. */
export function projectOf(main: string, extra: Record<string, string> = {}): ProjectSnapshot {
  return { texts: new Map([[MAIN_FILE, main], ...Object.entries(extra)]), assets: [] }
}

/**
 * A real client, speaking the same protocol the browser does. With `cookie`
 * it connects as that account, as a signed-in browser would.
 */
export function connect(port: number, docId: string, cookie?: string): TestClient {
  const doc = new Y.Doc()
  // y-websocket creates the socket itself; this subclass adds the cookie header.
  class WithCookie extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, cookie ? { headers: { Cookie: cookie } } : undefined)
    }
  }
  const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/ws`, docId, doc, {
    WebSocketPolyfill: WithCookie as unknown as typeof globalThis.WebSocket,
    disableBc: true,
  })
  const files = doc.getMap<Y.Text>(FILES_KEY)
  return {
    doc,
    get text() {
      const text = files.get(MAIN_FILE)
      if (!text) throw new Error('main.tex is not there yet; wait for the client to sync')
      return text
    },
    files,
    assets: doc.getMap<AssetInfo>(ASSETS_KEY),
    provider,
    close() {
      provider.destroy()
      doc.destroy()
    },
  }
}

export interface SignedIn {
  /** The Cookie header to send to act as this account. */
  cookie: string
  account: { id: string; displayName: string; hasEmail: boolean }
}

/** Creates a guest account, like a browser's first visit. */
export async function signUp(url: string, displayName?: string): Promise<SignedIn> {
  const response = await fetch(`${url}/api/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(displayName ? { displayName } : {}),
  })
  if (response.status !== 201) throw new Error(`sign-up failed: ${response.status}`)
  const setCookie = response.headers.get('set-cookie') ?? ''
  const { account } = (await response.json()) as { account: SignedIn['account'] }
  return { cookie: setCookie.split(';')[0], account }
}

/** Sends a JSON request, optionally as a signed-in account. */
export async function api(
  url: string,
  method: string,
  path: string,
  options: { as?: SignedIn; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(options.as ? { Cookie: options.as.cookie } : {}),
      ...options.headers,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers }
}

export async function waitFor(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export function synced(client: TestClient): Promise<void> {
  return waitFor(() => client.provider.synced, 'initial sync')
}

export async function tempDir(): Promise<{ dir: string; remove(): Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'collab-tex-test-'))
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) }
}
