// Spell checking for the browser. The work happens in spellWorker.ts; this
// side remembers every word's answer, so each word is looked up once, and
// keeps your own dictionary of words you've added (names, jargon).

const DICTIONARY_KEY = 'texjam:dictionary'

/** For each word: null if it is spelled correctly, or suggestions if not. */
export type SpellResults = Map<string, string[] | null>

class SpellChecker {
  private worker: Worker | null = null
  private readonly known = new Map<string, string[] | null>()
  private readonly waiting = new Map<number, (results: (string[] | null)[]) => void>()
  private nextId = 1
  private readonly personal: Set<string>

  constructor() {
    let saved: string[] = []
    try {
      saved = JSON.parse(localStorage.getItem(DICTIONARY_KEY) ?? '[]') as string[]
    } catch {
      // A damaged entry: start an empty dictionary.
    }
    this.personal = new Set(saved)
  }

  private start(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./spellWorker.ts', import.meta.url), { type: 'module' })
      this.worker.onmessage = (event: MessageEvent<{ id: number; results: (string[] | null)[] }>) => {
        this.waiting.get(event.data.id)?.(event.data.results)
        this.waiting.delete(event.data.id)
      }
    }
    return this.worker
  }

  /** Whether a word is in your own dictionary. */
  isAdded(word: string): boolean {
    return this.personal.has(word.toLowerCase())
  }

  /** Adds a word to your own dictionary, kept in this browser. */
  add(word: string): void {
    this.personal.add(word.toLowerCase())
    localStorage.setItem(DICTIONARY_KEY, JSON.stringify([...this.personal]))
  }

  /** Checks words, asking the worker only about ones not seen before. */
  async check(words: Iterable<string>): Promise<SpellResults> {
    const unique = [...new Set(words)]
    const unknown = unique.filter((word) => !this.known.has(word))
    if (unknown.length > 0) {
      const id = this.nextId++
      const results = await new Promise<(string[] | null)[]>((resolve) => {
        this.waiting.set(id, resolve)
        this.start().postMessage({ id, words: unknown })
      })
      unknown.forEach((word, index) => this.known.set(word, results[index]))
    }
    return new Map(unique.map((word) => [word, this.isAdded(word) ? null : (this.known.get(word) ?? null)]))
  }
}

/** One checker for the whole page; its worker starts on first use. */
export const spelling = new SpellChecker()
