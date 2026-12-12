import { StreamLanguage } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { type Action, type Diagnostic, forceLinting, linter } from '@codemirror/lint'
import { EditorState } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { basicSetup, EditorView } from 'codemirror'
import { useEffect, useRef } from 'react'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'
import * as Y from 'yjs'
import type { Problem } from '../../shared/latexCheck.ts'
import { findProblems } from './problems'
import type { Session } from './session'
import { spelling as spellChecker } from './spelling'

const theme = EditorView.theme({
  '&': { height: '100%', fontSize: '14px' },
  '.cm-scroller': {
    fontFamily: 'ui-monospace, "Cascadia Code", Consolas, Menlo, monospace',
    lineHeight: '1.55',
  },
  '.cm-content': { padding: '12px 0' },
  '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: '#9aa1ab' },
  '&.cm-focused': { outline: 'none' },
  // Spelling gets a dotted underline, so it reads as gentler than an error.
  '.cm-lintRange.cm-spelling': {
    backgroundImage: 'none',
    textDecoration: 'underline dotted #d92d20',
    textDecorationThickness: '2px',
    textUnderlineOffset: '3px',
  },
  '.cm-tooltip-lint': { maxWidth: '420px', fontFamily: 'system-ui, sans-serif' },
  '.cm-diagnostic': { padding: '6px 10px' },
  '.problem-tip-hint': { margin: '2px 0 0', color: '#667085', fontSize: '12.5px' },
  '.cm-diagnosticAction': { borderRadius: '5px', padding: '2px 8px', marginTop: '6px' },
})

/** Turns a checker problem into a CodeMirror underline with its fixes as buttons. */
function toDiagnostic(problem: Problem, length: number, onWordAdded: () => void): Diagnostic {
  const from = Math.min(problem.from, length)
  // A zero-width problem (say, at the start of the file) still needs a visible mark.
  const to = Math.min(Math.max(problem.to, from + 1), length)
  const actions: Action[] = (problem.fixes ?? []).map((fix) => ({
    name: fix.label,
    apply(view, at) {
      // The text may have moved since the check; shift the fix along with it.
      const shift = at - problem.from
      view.dispatch({
        changes: fix.changes.map((c) => ({ from: c.from + shift, to: c.to + shift, insert: c.insert })),
      })
    },
  }))
  if (problem.kind === 'spelling') {
    actions.push({
      name: 'Add to my dictionary',
      apply(view, at, end) {
        spellChecker.add(view.state.sliceDoc(at, end))
        onWordAdded()
        forceLinting(view)
      },
    })
  }
  return {
    from,
    to,
    severity: problem.severity,
    source: problem.kind === 'spelling' ? 'Spelling' : problem.kind === 'typo' ? 'Typing' : 'LaTeX',
    markClass: problem.kind === 'spelling' ? 'cm-spelling' : undefined,
    message: problem.message,
    renderMessage() {
      const box = document.createElement('div')
      const title = document.createElement('strong')
      title.textContent = problem.message
      box.append(title)
      if (problem.hint) {
        const hint = document.createElement('p')
        hint.className = 'problem-tip-hint'
        hint.textContent = problem.hint
        box.append(hint)
      }
      return box
    },
    actions,
  }
}

/** A request to move the cursor; `id` makes repeated jumps to one line distinct. */
export interface Jump {
  path: string
  line: number
  id: number
}

interface EditorProps {
  session: Session
  /** Project path of the file being edited. */
  path: string
  /** That file's shared text. */
  text: Y.Text
  jump: Jump | null
  /** Whether misspelled words are underlined. */
  spelling: boolean
  /** Called after a word is added to your dictionary, so the Problems list refreshes. */
  onWordAdded: () => void
}

export function Editor({ session, path, text, jump, spelling, onWordAdded }: EditorProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  // Read by the lint source, which is created once per file.
  const settings = useRef({ spelling, onWordAdded })
  settings.current = { spelling, onWordAdded }

  useEffect(() => {
    // Undo only your own edits to this file, never a collaborator's.
    const undoManager = new Y.UndoManager(text)
    const view = new EditorView({
      parent: hostRef.current!,
      state: EditorState.create({
        doc: text.toString(),
        extensions: [
          // Listed before basicSetup so undo/redo use the shared-document
          // history instead of CodeMirror's local one.
          keymap.of(yUndoManagerKeymap),
          basicSetup,
          StreamLanguage.define(stex),
          EditorView.lineWrapping,
          // Binds the editor to the shared text and draws remote cursors.
          yCollab(text, session.provider.awareness, { undoManager }),
          // Underlines problems a moment after typing stops (shared/latexCheck.ts).
          linter(
            async (view) => {
              const doc = view.state.doc
              const problems = await findProblems(session, path, doc.toString(), settings.current.spelling)
              // Someone typed while we were checking; a fresh check is already on its way.
              if (view.state.doc !== doc) return []
              return problems.map((p) => toDiagnostic(p, doc.length, () => settings.current.onWordAdded()))
            },
            { delay: 600 },
          ),
          theme,
        ],
      }),
    })
    viewRef.current = view
    return () => {
      viewRef.current = null
      view.destroy()
      undoManager.destroy()
    }
  }, [session, text, path])

  // Turning spelling on or off re-checks straight away.
  useEffect(() => {
    if (viewRef.current) forceLinting(viewRef.current)
  }, [spelling])

  // Declared after the effect above, so the editor for a newly opened file
  // already exists when a jump into that file arrives.
  const handledJump = useRef(0)
  useEffect(() => {
    const view = viewRef.current
    if (!view || !jump || jump.path !== path || jump.id === handledJump.current) return
    handledJump.current = jump.id // don't repeat it when this file is reopened later
    const line = Math.min(Math.max(jump.line, 1), view.state.doc.lines)
    const position = view.state.doc.line(line).from
    view.dispatch({
      selection: { anchor: position },
      effects: EditorView.scrollIntoView(position, { y: 'center' }),
    })
    view.focus()
  }, [jump, path, text])

  return <div className="editor" ref={hostRef} />
}
