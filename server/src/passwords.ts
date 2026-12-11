// Password hashing with scrypt, which is built into Node.
//
// Passwords, unlike the random keys in accounts.ts, are often guessable, so
// if the database ever leaked, an attacker would try millions of guesses
// against each hash. scrypt makes every guess deliberately slow and
// memory-hungry, the same job bcrypt does in Job_tracker. A random salt per
// password means two people with the same password get different hashes.
//
// Stored format: scrypt$N$r$p$<salt, base64>$<hash, base64>. The settings are
// stored with each hash, so they can be raised later without breaking old ones.
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'

const N = 2 ** 15 // cost: memory and time
const R = 8
const P = 1
const KEY_LENGTH = 64
const MAX_MEMORY = 64 * 1024 * 1024

export const MIN_PASSWORD_LENGTH = 8
export const MAX_PASSWORD_LENGTH = 128

function scrypt(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, KEY_LENGTH, { N: n, r, p, maxmem: MAX_MEMORY }, (err, key) =>
      err ? reject(err) : resolve(key),
    )
  })
}

/** Why a password is not acceptable, or null if it is. */
export function passwordProblem(password: unknown): string | null {
  if (typeof password !== 'string') return 'Choose a password'
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters`
  if (password.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters`
  return null
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const hash = await scrypt(password, salt, N, R, P)
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, r, p, salt, hash] = stored.split('$')
  if (scheme !== 'scrypt' || !hash) return false
  const expected = Buffer.from(hash, 'base64')
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), Number(n), Number(r), Number(p))
  // Compares every byte even after a mismatch, so the time taken reveals nothing.
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Spends as long as checking a real password. Used when the email is unknown,
 * so "no such account" takes as long as "wrong password" and an attacker
 * cannot tell from the timing which emails have accounts.
 */
let dummyHash: Promise<string> | null = null
export async function verifyAgainstNothing(password: string): Promise<false> {
  dummyHash ??= hashPassword('not a real password')
  await verifyPassword(password, await dummyHash)
  return false
}
