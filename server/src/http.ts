// Small helpers for handling HTTP requests, shared by the route handlers.
import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * Throw this from a route handler to answer with an error status, e.g.
 * `throw new HttpError(403, 'Only owners can do that')`. The server turns it
 * into a JSON response; any other exception becomes a 500.
 */
export class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** What a route handler answers with; the server sends it as JSON. */
export interface RouteResult {
  status: number
  body: unknown
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(JSON.stringify(body))
}

/**
 * Reads a request body, or returns null if it is larger than `limit` bytes.
 *
 * An oversized body is still read to the end (and thrown away) so the client
 * gets a proper "too large" response; hanging up mid-upload would show up in
 * the browser as a network error instead. A body several times over the limit
 * is not worth being polite about and is cut off.
 */
export function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let chunks: Buffer[] = []
    let size = 0
    let tooLarge = Number(req.headers['content-length'] ?? 0) > limit
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks = []
      }
      if (size > limit * 4) req.destroy()
      else if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => resolve(tooLarge ? null : Buffer.concat(chunks)))
    req.on('close', () => resolve(null)) // aborted or cut off; a no-op after 'end'
  })
}

/** Reads a small JSON body. An empty body counts as `{}`. */
export async function readJson(req: IncomingMessage, limit = 16 * 1024): Promise<unknown> {
  const body = await readBody(req, limit)
  if (!body) throw new HttpError(413, 'Request body is too large')
  if (body.length === 0) return {}
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON')
  }
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>()
  for (const part of (header ?? '').split(';')) {
    const separator = part.indexOf('=')
    if (separator < 0) continue
    const name = part.slice(0, separator).trim()
    const value = part.slice(separator + 1).trim()
    try {
      if (name && !cookies.has(name)) cookies.set(name, decodeURIComponent(value))
    } catch {
      // Malformed encoding: ignore this cookie.
    }
  }
  return cookies
}

export interface CookieOptions {
  maxAgeSeconds: number
  /** Only send the cookie over HTTPS. */
  secure: boolean
}

export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${options.maxAgeSeconds}`,
    // Page scripts cannot read it, so a script injected into the page
    // cannot steal it.
    'HttpOnly',
    // Not sent with requests started by other websites, so they cannot make
    // a signed-in browser change things here.
    'SameSite=Strict',
    ...(options.secure ? ['Secure'] : []),
  ].join('; ')
}

/**
 * Whether the browser reached us over HTTPS. Behind a proxy such as Fly.io's,
 * the connection to this server is plain HTTP; the proxy says what the
 * browser used in X-Forwarded-Proto.
 */
export function isHttps(req: IncomingMessage): boolean {
  return req.headers['x-forwarded-proto'] === 'https'
}

/**
 * The visitor's network address, for rate limiting. Behind Fly.io's proxy,
 * every connection comes from the proxy itself, which puts the real address
 * in Fly-Client-IP. Only trust that header when we know the proxy is there;
 * otherwise anyone could send it and pretend to be a different address.
 */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  const forwarded = req.headers['fly-client-ip']
  if (trustProxy && typeof forwarded === 'string' && forwarded) return forwarded
  return req.socket.remoteAddress ?? 'unknown'
}
