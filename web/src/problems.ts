// Runs the checker (shared/latexCheck.ts) and the spell checker over the
// project, for the editor's underlines and the Problems list.
import { useEffect, useState } from 'react'
import { checkLatex, type Problem, type ProjectContext, projectContext } from '../../shared/latexCheck.ts'
import { MAIN_FILE } from '../../shared/project.ts'
import type { Session } from './session'
import { spelling } from './spelling'

const SPELLING_KEY = 'texjam:spelling'
/** At most this many spelling problems per file, so a foreign-language file doesn't flood the list. */
const MAX_SPELLING = 100

export interface FileProblem extends Problem {
  path: string
  line: number
}

/** Only LaTeX source is checked; .bib, .sty and figures are not prose. */
const isCheckable = (path: string) => path.endsWith('.tex')

// The project-wide facts (labels, files, bibliography) are rebuilt only when
// the document changes, not on every check.
const contexts = new WeakMap<Session, { version: number; context: ProjectContext }>()
const versions = new WeakMap<Session, number>()

function contextOf(session: Session): ProjectContext {
  if (!versions.has(session)) {
    versions.set(session, 0)
    session.provider.doc.on('update', () => versions.set(session, versions.get(session)! + 1))
  }
  const version = versions.get(session)!
  const cached = contexts.get(session)
  if (cached?.version === version) return cached.context
  const files = session.listFiles()
  const texts = new Map(
    files.filter((file) => file.kind === 'text').map((file) => [file.path, session.getText(file.path)?.toString() ?? '']),
  )
  const context = projectContext(texts, files.map((file) => file.path))
  contexts.set(session, { version, context })
  return context
}

/** Every problem in one file's text, spelling included if `withSpelling`. */
export async function findProblems(session: Session, path: string, text: string, withSpelling: boolean): Promise<Problem[]> {
  if (!isCheckable(path)) return []
  const { problems, words } = checkLatex(text, contextOf(session), path === MAIN_FILE)
  if (!withSpelling || words.length === 0) return problems

  const results = await spelling.check(words.map((w) => w.word))
  const misspelled: Problem[] = []
  for (const { word, from, to } of words) {
    const suggestions = results.get(word)
    if (!suggestions) continue
    misspelled.push({
      from, to, severity: 'info', kind: 'spelling',
      message: `“${word}” may be misspelled`,
      fixes: suggestions.map((suggestion) => ({ label: suggestion, changes: [{ from, to, insert: suggestion }] })),
    })
    if (misspelled.length >= MAX_SPELLING) break
  }
  return [...problems, ...misspelled].sort((a, b) => a.from - b.from)
}

/** Whether spelling is checked; remembered in this browser. On unless turned off. */
export function useSpellingSetting(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => localStorage.getItem(SPELLING_KEY) !== 'off')
  const set = (value: boolean) => {
    localStorage.setItem(SPELLING_KEY, value ? 'on' : 'off')
    setOn(value)
  }
  return [on, set]
}

/**
 * Every problem in every file, kept up to date as anyone edits: rechecked
 * after a short pause, like the compile.
 */
export function useProblems(session: Session | null, withSpelling: boolean, refreshKey: number): FileProblem[] {
  const [problems, setProblems] = useState<FileProblem[]>([])

  useEffect(() => {
    if (!session) return
    let cancelled = false
    let timer = 0
    const run = async () => {
      const all: FileProblem[] = []
      for (const file of session.listFiles()) {
        if (file.kind !== 'text' || !isCheckable(file.path)) continue
        const text = session.getText(file.path)?.toString() ?? ''
        const lineStarts = [0]
        for (let i = 0; i < text.length; i++) if (text[i] === '\n') lineStarts.push(i + 1)
        const lineOf = (position: number) => {
          let low = 0
          let high = lineStarts.length - 1
          while (low < high) {
            const middle = (low + high + 1) >> 1
            if (lineStarts[middle] <= position) low = middle
            else high = middle - 1
          }
          return low + 1
        }
        for (const problem of await findProblems(session, file.path, text, withSpelling)) {
          all.push({ ...problem, path: file.path, line: lineOf(problem.from) })
        }
      }
      if (!cancelled) setProblems(all)
    }
    const schedule = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void run(), 800)
    }
    void run()
    session.provider.doc.on('update', schedule)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      session.provider.doc.off('update', schedule)
    }
  }, [session, withSpelling, refreshKey])

  return problems
}
