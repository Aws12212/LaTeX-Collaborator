import { useState } from 'react'
import { MAIN_FILE } from '../../shared/project.ts'
import { Icon } from './Icon'
import type { FileProblem } from './problems'
import { Switch } from './Switch'

interface ProblemsPanelProps {
  problems: FileProblem[]
  onJump: (file: string, line: number) => void
  spelling: boolean
  onSpellingChange: (on: boolean) => void
}

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 }

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/**
 * The bar under the editor: how many problems the project has, opening into
 * a list. Clicking a problem jumps to it.
 */
export function ProblemsPanel({ problems, onJump, spelling, onSpellingChange }: ProblemsPanelProps) {
  const [open, setOpen] = useState(false)
  const errors = problems.filter((p) => p.severity === 'error').length
  const spellingCount = problems.filter((p) => p.kind === 'spelling').length
  const others = problems.length - errors - spellingCount

  const summary =
    problems.length === 0
      ? 'No problems found'
      : [
          errors && plural(errors, 'error'),
          others && plural(others, 'warning'),
          spellingCount && plural(spellingCount, 'spelling issue'),
        ]
          .filter(Boolean)
          .join(' · ')

  // Most serious first, then main.tex first, then in reading order.
  const sorted = [...problems].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      Number(b.path === MAIN_FILE) - Number(a.path === MAIN_FILE) ||
      a.path.localeCompare(b.path) ||
      a.from - b.from,
  )

  return (
    <div className={`problems ${open ? 'problems-open' : ''}`}>
      <div className="problems-bar">
        <button
          className={`problems-toggle problems-${errors ? 'error' : problems.length ? 'warning' : 'ok'}`}
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          disabled={problems.length === 0}
        >
          <span className="problems-dot" aria-hidden="true" />
          {summary}
          {problems.length > 0 && <Icon name="chevronDown" size={14} />}
        </button>
        <Switch
          checked={spelling}
          onChange={onSpellingChange}
          label="Spelling"
          title={spelling ? 'Spelling is checked (English)' : 'Spelling is not checked'}
        />
      </div>
      {open && problems.length > 0 && (
        <ul className="problems-list">
          {sorted.map((problem, index) => (
            <li key={`${problem.path}:${problem.from}:${index}`}>
              <button
                className="problems-item"
                onClick={() => onJump(problem.path, problem.line)}
                title={problem.hint ?? problem.message}
              >
                <span className={`problems-dot problems-${problem.severity}`} aria-hidden="true" />
                <span className="problems-where">
                  {problem.path === MAIN_FILE ? `Line ${problem.line}` : `${problem.path}:${problem.line}`}
                </span>
                <span className="problems-message">
                  {problem.message}
                  {problem.hint && <span className="problems-hint">{problem.hint}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
