// How you appear to collaborators: the name comes from your account; the
// colour of your cursor is picked once and kept in this browser.
export interface Identity {
  accountId: string
  name: string
  color: string
}

const STORAGE_KEY = 'collab-tex:identity'
const COLORS = ['#2f5da8', '#d9731f', '#2e8b57', '#a23b72', '#6b4fbb', '#b07d12', '#c0392b', '#1a8a8a']

interface Stored {
  color: string
  /** A name typed before accounts existed; offered to the new account once. */
  name?: string
}

function load(): Stored | null {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    if (stored && typeof stored.color === 'string') {
      return { color: stored.color, name: typeof stored.name === 'string' ? stored.name : undefined }
    }
  } catch {
    // Unreadable or blocked storage.
  }
  return null
}

/** This browser's cursor colour, chosen at random the first time. */
export function loadColor(): string {
  const stored = load()
  if (stored) return stored.color
  const color = COLORS[Math.floor(Math.random() * COLORS.length)]
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ color }))
  } catch {
    // Storage may be unavailable (private window); the colour just won't persist.
  }
  return color
}

/** A name this browser used before accounts existed, if any. */
export function legacyName(): string | undefined {
  return load()?.name
}
