// Finds mistakes in LaTeX source without compiling it, so people see them as
// they type: unclosed braces and maths, \begin without \end, references to
// labels or files that don't exist, special characters that only work in
// maths, and small typing slips. It also collects the prose words, which the
// browser spell-checks separately (web/src/spelling.ts).
//
// It reads the source roughly the way TeX does: % starts a comment, \name is
// a command, $...$ is maths, and some command arguments (labels, file names,
// options) are names rather than prose, so they are not checked as text.
// It is a helper, not a compiler: when in doubt it says nothing, because a
// checker that cries wolf gets ignored.

export type Severity = 'error' | 'warning' | 'info'

export interface Change {
  from: number
  to: number
  insert: string
}

/** A one-click correction. */
export interface Fix {
  label: string
  changes: Change[]
}

export interface Problem {
  from: number
  to: number
  severity: Severity
  kind: 'latex' | 'typo' | 'spelling'
  message: string
  /** How to fix it, in plain words. */
  hint?: string
  fixes?: Fix[]
}

/** A word of prose, for the spell checker. */
export interface Word {
  word: string
  from: number
  to: number
}

/** What the checker needs to know about the rest of the project. */
export interface ProjectContext {
  /** Every file path in the project. */
  files: ReadonlySet<string>
  /** Every \label in every file, with how many times it is defined. */
  labels: ReadonlyMap<string, number>
  /** Citation keys from .bib files and \bibitem, or null if there is no bibliography to check against. */
  citeKeys: ReadonlySet<string> | null
  /** Folders from \graphicspath, where \includegraphics also looks. */
  graphicsPaths: readonly string[]
}

export interface CheckResult {
  problems: Problem[]
  words: Word[]
}

const MAX_PROBLEMS = 200

const REF_COMMANDS = new Set(['ref', 'eqref', 'pageref', 'autoref', 'cref', 'Cref', 'vref', 'nameref', 'labelcref'])
const CITE_COMMANDS = new Set([
  'cite', 'citep', 'citet', 'citealp', 'citealt', 'citeauthor', 'citeyear', 'parencite', 'textcite',
  'autocite', 'footcite', 'nocite', 'Cite', 'Citep', 'Citet', 'Textcite', 'Parencite', 'Autocite',
])

/** How many {...} arguments of each command are names or settings, not prose. */
const RAW_ARGS: Record<string, number> = {
  label: 1, bibitem: 1, usepackage: 1, RequirePackage: 1, documentclass: 1,
  usetheme: 1, usecolortheme: 1, usefonttheme: 1, useinnertheme: 1, useoutertheme: 1, usetikzlibrary: 1,
  input: 1, include: 1, includeonly: 1, includegraphics: 1, includepdf: 1, bibliography: 1,
  bibliographystyle: 1, addbibresource: 1, graphicspath: 1, url: 1, href: 1, hspace: 1, vspace: 1,
  color: 1, textcolor: 1, colorbox: 1, pagestyle: 1, thispagestyle: 1, pagenumbering: 1,
  setlength: 2, addtolength: 2, setcounter: 2, addtocounter: 2, newlength: 1, definecolor: 3,
  newcommand: 2, renewcommand: 2, providecommand: 2, newenvironment: 3, renewenvironment: 3,
  DeclareMathOperator: 2, newtheorem: 2, setbeamertemplate: 2, setbeamercolor: 2, setbeamerfont: 2,
  author: 1, institute: 1, date: 1, hypersetup: 1, geometry: 1, lstset: 1, tikzset: 1, pgfplotsset: 1,
}
for (const name of [...REF_COMMANDS, ...CITE_COMMANDS]) RAW_ARGS[name] = 1

const MATH_ENVS = new Set([
  'equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
  'flalign', 'flalign*', 'alignat', 'alignat*', 'eqnarray', 'eqnarray*', 'math', 'displaymath',
])
/** Where & separates columns. */
const ALIGN_ENVS = new Set([
  'tabular', 'tabular*', 'tabularx', 'array', 'longtable', 'tabu', 'matrix', 'pmatrix', 'bmatrix',
  'vmatrix', 'Vmatrix', 'smallmatrix', 'cases', 'split', 'aligned', 'alignedat', 'gathered', 'tblr',
  'align', 'align*', 'flalign', 'flalign*', 'alignat', 'alignat*', 'eqnarray', 'eqnarray*', 'tabbing',
])
/** Content is taken literally, up to \end{name}. */
const VERBATIM_ENVS = new Set(['verbatim', 'verbatim*', 'Verbatim', 'lstlisting', 'minted', 'comment', 'filecontents'])
/** Content is drawing code, not prose. */
const CODE_ENVS = new Set(['tikzpicture', 'pgfpicture', 'axis', 'forest', 'circuitikz'])
/** How many {...} arguments after \begin{name} are settings. */
const ENV_RAW_ARGS: Record<string, number> = {
  tabular: 1, 'tabular*': 2, tabularx: 2, array: 1, longtable: 1, tabu: 1, minipage: 1,
  multicols: 1, column: 1, wrapfigure: 2, thebibliography: 1, subfigure: 1, alignat: 1, 'alignat*': 1,
}
const GRAPHICS_EXTENSIONS = ['', '.pdf', '.png', '.jpg', '.jpeg', '.eps']
/** Words that are fine twice in a row ("had had", "that that"). */
const ALLOWED_REPEATS = new Set(['had', 'that', 'is', 'do'])

// --- The project as a whole ------------------------------------------------

/** The text with % comments blanked out (positions stay the same). */
function withoutComments(text: string): string {
  return text.replace(/(^|[^\\])%.*$/gm, (match, before: string) => before + ' '.repeat(match.length - before.length))
}

/** Collects what the checker needs to know about every file in the project. */
export function projectContext(texts: ReadonlyMap<string, string>, files: Iterable<string>): ProjectContext {
  const labels = new Map<string, number>()
  const keys = new Set<string>()
  let hasBibliography = false
  const graphicsPaths: string[] = []

  for (const [path, raw] of texts) {
    if (path.endsWith('.bib')) {
      hasBibliography = true
      for (const match of raw.matchAll(/@\s*([A-Za-z]+)\s*[{(]\s*([^,\s]+)\s*,/g)) {
        if (!/^(comment|string|preamble)$/i.test(match[1])) keys.add(match[2])
      }
      continue
    }
    const text = withoutComments(raw)
    for (const match of text.matchAll(/\\label\s*\{([^}]+)\}/g)) {
      const label = match[1].trim()
      labels.set(label, (labels.get(label) ?? 0) + 1)
    }
    for (const match of text.matchAll(/\\bibitem\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
      hasBibliography = true
      keys.add(match[1].trim())
    }
    for (const match of text.matchAll(/\\graphicspath\s*\{((?:\s*\{[^}]*\})+)\s*\}/g)) {
      for (const folder of match[1].matchAll(/\{([^}]*)\}/g)) graphicsPaths.push(folder[1])
    }
  }
  return { files: new Set(files), labels, citeKeys: hasBibliography ? keys : null, graphicsPaths }
}

/** The closest of `options` to `wanted`, if it is a likely typo of it. */
function closest(wanted: string, options: Iterable<string>): string | null {
  let best: string | null = null
  let bestDistance = Math.max(1, Math.min(3, Math.floor(wanted.length / 3)))
  for (const option of options) {
    const d = editDistance(wanted.toLowerCase(), option.toLowerCase())
    if (d <= bestDistance) {
      best = option
      bestDistance = d - 1 // must beat this from now on
    }
  }
  return best
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 99
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[b.length]
}

/** The project file a path refers to, or why there isn't one. */
function findFile(
  name: string,
  candidates: string[],
  files: ReadonlySet<string>,
): { found: true } | { found: false; wrongCase: string | null } {
  if (candidates.some((candidate) => files.has(candidate))) return { found: true }
  const lower = new Map([...files].map((file) => [file.toLowerCase(), file]))
  for (const candidate of candidates) {
    const match = lower.get(candidate.toLowerCase())
    if (match) return { found: false, wrongCase: match }
  }
  return { found: false, wrongCase: null }
}

// --- One file ----------------------------------------------------------------

interface OpenEnv {
  name: string
  from: number
  to: number
}

interface OpenMath {
  kind: '$' | '$$' | '\\(' | '\\[' | 'env'
  from: number
  to: number
}

/**
 * Checks one file. `isMain` is true for main.tex, which must contain the
 * whole document's structure.
 */
export function checkLatex(text: string, context: ProjectContext, isMain = false): CheckResult {
  const problems: Problem[] = []
  const prose: [number, number][] = []
  const braces: number[] = []
  const envs: OpenEnv[] = []
  let math: OpenMath | null = null
  let proseStart = 0
  let i = 0

  const report = (problem: Problem) => {
    if (problems.length < MAX_PROBLEMS) problems.push(problem)
  }
  const lineOf = (position: number) => text.slice(0, position).split('\n').length
  const inEnv = (names: ReadonlySet<string>) => envs.some((env) => names.has(env.name))
  const isProse = () => math === null && !inEnv(CODE_ENVS)
  const flush = (end: number) => {
    if (end > proseStart && isProse()) prose.push([proseStart, end])
  }

  /** Reads a {...} group starting at `open`; returns the index after its }, or -1 if it never closes. */
  const groupEnd = (open: number): number => {
    let depth = 0
    for (let j = open; j < text.length; j++) {
      const c = text[j]
      if (c === '\\') j++
      else if (c === '%') {
        const newline = text.indexOf('\n', j)
        if (newline < 0) return -1
        j = newline
      } else if (c === '{') depth++
      else if (c === '}' && --depth === 0) return j + 1
    }
    return -1
  }
  /** Skips spaces and at most one line break (a blank line ends a paragraph). */
  const skipSpace = (from: number): number => {
    let j = from
    let newlines = 0
    while (j < text.length && /\s/.test(text[j])) {
      if (text[j] === '\n' && ++newlines > 1) break
      j++
    }
    return j
  }
  /** Reads [..] options and `count` {..} arguments as names, not prose. Returns the groups and where they end. */
  const rawArgs = (from: number, count: number) => {
    const groups: { from: number; to: number }[] = []
    let j = from
    for (;;) {
      const k = skipSpace(j)
      if (text[k] === '[') {
        const close = text.indexOf(']', k)
        if (close < 0) break
        j = close + 1
      } else if (text[k] === '{' && groups.length < count) {
        const end = groupEnd(k)
        if (end < 0) break // unclosed: the main loop will report the {
        groups.push({ from: k + 1, to: end - 1 })
        j = end
      } else break
    }
    return { groups, end: j }
  }

  const unclosedMath = (open: OpenMath, why: string) =>
    report({
      from: open.from,
      to: open.to,
      severity: 'error',
      kind: 'latex',
      message: `${open.kind === 'env' ? 'This maths' : `This ${open.kind}`} is never closed${why}`,
      hint:
        open.kind === '$'
          ? 'Add the closing $ after the formula. If you meant a dollar sign, write \\$.'
          : 'Close the formula before the paragraph ends.',
    })

  const checkFileArg = (command: string, group: { from: number; to: number }) => {
    const value = text.slice(group.from, group.to)
    const names = command === 'bibliography' ? value.split(',') : [value]
    let offset = group.from
    for (const raw of names) {
      const name = raw.trim().replace(/^\.\//, '')
      const start = offset + raw.indexOf(raw.trim())
      offset += raw.length + 1
      if (!name || /[\\#]/.test(name)) continue
      let candidates: string[]
      if (command === 'includegraphics') {
        const folders = ['', ...context.graphicsPaths.map((p) => p.replace(/^\.\//, ''))]
        candidates = folders.flatMap((folder) => GRAPHICS_EXTENSIONS.map((ext) => folder + name + ext))
      } else if (command === 'bibliography') {
        candidates = [name.endsWith('.bib') ? name : `${name}.bib`]
      } else if (command === 'addbibresource') {
        candidates = [name]
      } else {
        candidates = [name, `${name}.tex`]
      }
      const result = findFile(name, candidates, context.files)
      if (result.found) continue
      const wrongCase = result.wrongCase
      report({
        from: start,
        to: start + name.length,
        severity: 'error',
        kind: 'latex',
        message: wrongCase
          ? `“${name}” has the wrong capitals: the file is called “${wrongCase}”`
          : `There is no file “${name}” in this project`,
        hint: wrongCase
          ? 'File names on the server are case-sensitive.'
          : command === 'includegraphics'
            ? 'Upload the image with "Upload files", or check the folder and spelling.'
            : 'Upload the file, or check the folder and spelling.',
        fixes: wrongCase
          ? [{ label: `Use “${wrongCase}”`, changes: [{ from: start, to: start + name.length, insert: wrongCase.replace(/\.tex$/, '') }] }]
          : undefined,
      })
    }
  }

  const checkKeys = (command: string, group: { from: number; to: number }) => {
    let offset = group.from
    for (const raw of text.slice(group.from, group.to).split(',')) {
      const key = raw.trim()
      const start = offset + raw.indexOf(key)
      offset += raw.length + 1
      if (!key || /[\\#]/.test(key)) continue
      if (command === 'label') {
        if ((context.labels.get(key) ?? 0) > 1) {
          report({
            from: start, to: start + key.length, severity: 'warning', kind: 'latex',
            message: `The label “${key}” is used more than once`,
            hint: 'References to it will point at only one of them. Give each a different name.',
          })
        }
      } else if (REF_COMMANDS.has(command)) {
        if (!context.labels.has(key)) {
          const suggestion = closest(key, context.labels.keys())
          report({
            from: start, to: start + key.length, severity: 'warning', kind: 'latex',
            message: `There is no \\label{${key}} in this project`,
            hint: 'The reference will print as “??”. Check the spelling, or add the label.',
            fixes: suggestion ? [{ label: `Use “${suggestion}”`, changes: [{ from: start, to: start + key.length, insert: suggestion }] }] : undefined,
          })
        }
      } else if (CITE_COMMANDS.has(command) && context.citeKeys && !context.citeKeys.has(key) && key !== '*') {
        const suggestion = closest(key, context.citeKeys)
        report({
          from: start, to: start + key.length, severity: 'warning', kind: 'latex',
          message: `There is no source “${key}” in the bibliography`,
          hint: 'The citation will print as “?”. Check the key in your .bib file.',
          fixes: suggestion ? [{ label: `Use “${suggestion}”`, changes: [{ from: start, to: start + key.length, insert: suggestion }] }] : undefined,
        })
      }
    }
  }

  const special = (c: string, at: number) => {
    const escaped: Record<string, string> = { _: '\\_', '^': '\\textasciicircum{}', '&': '\\&', '#': '\\#' }
    const message: Record<string, string> = {
      _: '_ only works in maths',
      '^': '^ only works in maths',
      '&': '& only works inside a table or aligned maths',
      '#': '# only works inside command definitions',
    }
    report({
      from: at, to: at + 1, severity: 'error', kind: 'latex',
      message: message[c],
      hint: c === '_' || c === '^'
        ? `Put the formula in $...$ (like $x${c}2$), or write ${escaped[c]} for the symbol itself.`
        : `Write ${escaped[c]} to print the symbol itself.`,
      fixes: [{ label: `Write ${escaped[c]}`, changes: [{ from: at, to: at + 1, insert: escaped[c] }] }],
    })
  }

  while (i < text.length) {
    const c = text[i]

    if (c === '%') {
      flush(i)
      const newline = text.indexOf('\n', i)
      i = newline < 0 ? text.length : newline
      proseStart = i
      continue
    }

    if (c === '\n') {
      // A blank line ends the paragraph; inline maths cannot cross it.
      if (/^\n[ \t]*\n/.test(text.slice(i, i + 200))) {
        if (math && math.kind !== 'env') {
          unclosedMath(math, ' (maths cannot run across a blank line)')
          math = null
        } else if (math) {
          report({
            from: i, to: i + 1, severity: 'error', kind: 'latex',
            message: 'A blank line inside an equation',
            hint: 'LaTeX stops with “Missing $ inserted”. Remove the blank line, or start it with %.',
          })
        }
      }
      i++
      continue
    }

    if (c === '\\') {
      const nameMatch = /^[A-Za-z@]+\*?/.exec(text.slice(i + 1, i + 40))
      if (!nameMatch) {
        // \( \) \[ \] start and end maths; \$ \% \{ \\ and friends are just characters.
        const symbol = text[i + 1] ?? ''
        if (symbol === '(' || symbol === '[') {
          flush(i)
          if (!math) math = { kind: symbol === '(' ? '\\(' : '\\[', from: i, to: i + 2 }
          proseStart = i + 2
        } else if (symbol === ')' || symbol === ']') {
          flush(i)
          const opener = symbol === ')' ? '\\(' : '\\['
          if (math?.kind === opener) math = null
          else {
            report({
              from: i, to: i + 2, severity: 'error', kind: 'latex',
              message: `\\${symbol} closes maths that was never opened with \\${symbol === ')' ? '(' : '['}`,
            })
          }
          proseStart = i + 2
        } else if (symbol !== '') {
          // An escaped character ends a word; keep it out of the prose.
          flush(i)
          proseStart = i + 2
        }
        i += 2
        continue
      }

      flush(i)
      const name = nameMatch[0].replace(/\*$/, '')
      let j = i + 1 + nameMatch[0].length

      if (name === 'begin' || name === 'end') {
        const open = skipSpace(j)
        const close = text[open] === '{' ? text.indexOf('}', open) : -1
        if (close < 0) {
          i = j
          proseStart = i
          continue
        }
        const env = text.slice(open + 1, close).trim()
        j = close + 1
        if (name === 'begin') {
          if (VERBATIM_ENVS.has(env)) {
            const endTag = text.indexOf(`\\end{${env}}`, j)
            if (endTag < 0) {
              report({
                from: i, to: j, severity: 'error', kind: 'latex',
                message: `\\begin{${env}} is never ended`,
                hint: `Add \\end{${env}} where it should stop.`,
              })
              i = text.length
            } else i = endTag + `\\end{${env}}`.length
            proseStart = i
            continue
          }
          envs.push({ name: env, from: i, to: j })
          if (MATH_ENVS.has(env) && !math) math = { kind: 'env', from: i, to: j }
          j = rawArgs(j, ENV_RAW_ARGS[env] ?? 0).end
        } else {
          const top = envs[envs.length - 1]
          const depth = envs.map((e) => e.name).lastIndexOf(env)
          if (depth < 0) {
            report({
              from: i, to: j, severity: 'error', kind: 'latex',
              message: `\\end{${env}} has no matching \\begin{${env}}`,
              hint: top ? `The open environment here is ${top.name} (line ${lineOf(top.from)}).` : undefined,
            })
          } else {
            for (const unclosed of envs.splice(depth + 1)) {
              report({
                from: unclosed.from, to: unclosed.to, severity: 'error', kind: 'latex',
                message: `\\begin{${unclosed.name}} is never ended`,
                hint: `Add \\end{${unclosed.name}} before \\end{${env}} on line ${lineOf(i)}.`,
              })
            }
            envs.pop()
            if (math?.kind === 'env' && MATH_ENVS.has(env)) math = null
          }
        }
        i = j
        proseStart = i
        continue
      }

      if (name === 'verb') {
        const delimiter = text[j]
        const end = delimiter ? text.indexOf(delimiter, j + 1) : -1
        i = end < 0 ? j : end + 1
        proseStart = i
        continue
      }

      if (name === 'def' || name === 'gdef' || name === 'edef' || name === 'xdef') {
        const body = text.indexOf('{', j)
        const end = body < 0 ? -1 : groupEnd(body)
        i = end < 0 ? j : end
        proseStart = i
        continue
      }

      const count = RAW_ARGS[name] ?? 0
      const { groups, end } = rawArgs(j, count)
      if (groups.length > 0) {
        const first = groups[0]
        if (['input', 'include', 'includegraphics', 'bibliography', 'addbibresource'].includes(name)) {
          checkFileArg(name, first)
        } else if (name === 'label' || REF_COMMANDS.has(name) || CITE_COMMANDS.has(name)) {
          checkKeys(name, first)
        }
      }
      i = end
      proseStart = i
      continue
    }

    if (c === '$') {
      flush(i)
      const double = text[i + 1] === '$'
      const kind = double ? '$$' : '$'
      if (!math) math = { kind, from: i, to: i + kind.length }
      else if (math.kind === kind) math = null
      else {
        report({
          from: i, to: i + kind.length, severity: 'error', kind: 'latex',
          message: `${kind} inside maths that is already open`,
          hint: `The maths opened on line ${lineOf(math.from)} is still open here.`,
        })
      }
      i += kind.length
      proseStart = i
      continue
    }

    if (c === '{') {
      flush(i)
      braces.push(i)
      i++
      proseStart = i
      continue
    }

    if (c === '}') {
      flush(i)
      if (braces.length > 0) braces.pop()
      else {
        report({
          from: i, to: i + 1, severity: 'error', kind: 'latex',
          message: 'This } has no matching {',
          hint: 'Delete it, or add the { that it closes.',
          fixes: [{ label: 'Delete this }', changes: [{ from: i, to: i + 1, insert: '' }] }],
        })
      }
      i++
      proseStart = i
      continue
    }

    if (math === null && !inEnv(CODE_ENVS)) {
      if (c === '_' || c === '^' || c === '#' || (c === '&' && !inEnv(ALIGN_ENVS))) {
        flush(i)
        special(c, i)
        i++
        proseStart = i
        continue
      }
    }
    i++
  }
  flush(text.length)

  if (math) unclosedMath(math, '')
  for (const open of braces) {
    report({
      from: open, to: open + 1, severity: 'error', kind: 'latex',
      message: 'This { is never closed',
      hint: 'Add the matching } where the group should end.',
    })
  }
  for (const env of envs) {
    report({
      from: env.from, to: env.to, severity: 'error', kind: 'latex',
      message: `\\begin{${env.name}} is never ended`,
      hint: `Add \\end{${env.name}} where it should stop.`,
    })
  }
  if (isMain && !/\\documentclass/.test(withoutComments(text))) {
    report({
      from: 0, to: 0, severity: 'error', kind: 'latex',
      message: 'main.tex has no \\documentclass',
      hint: 'main.tex is the file that gets compiled, so it must start with \\documentclass{...}.',
    })
  } else if (isMain && !/\\begin\s*\{document\}/.test(withoutComments(text))) {
    report({
      from: 0, to: 0, severity: 'error', kind: 'latex',
      message: 'main.tex has no \\begin{document}',
      hint: 'Everything printed goes between \\begin{document} and \\end{document}.',
    })
  }

  const words: Word[] = []
  for (const [from, to] of prose) {
    const run = text.slice(from, to)
    checkTypos(run, from, report)
    for (const match of run.matchAll(/[A-Za-z]+(?:'[A-Za-z]+)*/g)) {
      const word = match[0]
      const start = from + match.index
      const before = text[start - 1] ?? ''
      const after = text[start + word.length] ?? ''
      // Skip acronyms, CamelCase names (LaTeX, TeXjam), and pieces of numbers like "3rd".
      if (word.length < 2 || /[A-Z]/.test(word.slice(1)) || /\d/.test(before + after)) continue
      words.push({ word, from: start, to: start + word.length })
    }
  }

  problems.sort((a, b) => a.from - b.from)
  return { problems, words }
}

/** Small typing slips in a run of prose that starts at `offset`. */
function checkTypos(run: string, offset: number, report: (problem: Problem) => void): void {
  for (const match of run.matchAll(/\b([A-Za-z]+)(\s+)(\1)\b/gi)) {
    if (ALLOWED_REPEATS.has(match[1].toLowerCase())) continue
    const firstEnd = offset + match.index + match[1].length
    const secondStart = firstEnd + match[2].length
    report({
      from: secondStart, to: secondStart + match[3].length, severity: 'warning', kind: 'typo',
      message: `“${match[1]}” twice in a row`,
      fixes: [{ label: 'Remove the repeated word', changes: [{ from: firstEnd, to: secondStart + match[3].length, insert: '' }] }],
    })
  }

  const quotes = [...run.matchAll(/"/g)].map((match) => offset + match.index)
  for (let q = 0; q + 1 < quotes.length; q += 2) {
    const [open, close] = [quotes[q], quotes[q + 1]]
    report({
      from: open, to: close + 1, severity: 'info', kind: 'typo',
      message: 'Straight quotes print as two closing quotes',
      hint: "In LaTeX, quotes are typed ``like this'' (two backticks, then two apostrophes).",
      fixes: [{ label: "Use ``…''", changes: [{ from: open, to: open + 1, insert: '``' }, { from: close, to: close + 1, insert: "''" }] }],
    })
  }

  for (const match of run.matchAll(/[a-z]{2}([.!?])(?=[A-Z][a-z])/g)) {
    const at = offset + match.index + 3
    report({
      from: at - 1, to: at + 1, severity: 'info', kind: 'typo',
      message: `Missing space after “${match[1]}”`,
      fixes: [{ label: 'Add a space', changes: [{ from: at, to: at, insert: ' ' }] }],
    })
  }

  for (const match of run.matchAll(/(?<=\S)([ \t]+)([,;:!?])(?=\s|$)/g)) {
    const from = offset + match.index
    report({
      from, to: from + match[0].length, severity: 'info', kind: 'typo',
      message: `Space before “${match[2]}”`,
      fixes: [{ label: 'Remove the space', changes: [{ from, to: from + match[1].length, insert: '' }] }],
    })
  }
}
