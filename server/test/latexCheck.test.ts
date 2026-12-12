import { describe, expect, it } from 'vitest'
import { checkLatex, type Problem, projectContext } from '../../shared/latexCheck.ts'
import { explainLatexError } from '../../shared/latexErrors.ts'

/** Checks `text` as main.tex in a project with these other files. */
function check(text: string, others: Record<string, string> = {}, extraFiles: string[] = []) {
  const texts = new Map(Object.entries({ 'main.tex': text, ...others }))
  const context = projectContext(texts, [...texts.keys(), ...extraFiles])
  return checkLatex(text, context, false)
}
const messages = (problems: Problem[]) => problems.map((p) => p.message)
/** The text a problem points at. */
const at = (text: string, p: Problem) => text.slice(p.from, p.to)

const GOOD = String.raw`\documentclass{article}
\usepackage{graphicx}
% A comment with $ and { and _ in it is ignored.
\begin{document}
\section{Intro}\label{sec:intro}
See Section~\ref{sec:intro} and $x_1 + y^2$ and \[ a_i \]
\begin{tabular}{l|c}
a & b \\
\end{tabular}
\begin{align}
x &= 1
\end{align}
Price: \$5, 50\%, \_under, \& more. \verb|$_&#{| and \url{http://a.com/x_y#z}.
\end{document}
`

describe('checkLatex: no false alarms', () => {
  it('finds nothing wrong in a correct document', () => {
    expect(check(GOOD).problems).toEqual([])
  })

  it('accepts a correct main.tex', () => {
    const texts = new Map([['main.tex', GOOD]])
    expect(checkLatex(GOOD, projectContext(texts, ['main.tex']), true).problems).toEqual([])
  })

  it('skips verbatim, definitions and drawing code', () => {
    const text = String.raw`\newcommand{\vect}[1]{\mathbf{#1}_x}
\def\x#1{#1_2}
\begin{verbatim}
a_b & c { $
\end{verbatim}
\begin{tikzpicture}
\draw (0,0) -- (1,1) node[above] {a_b};
\end{tikzpicture}`
    expect(check(text).problems).toEqual([])
  })
})

describe('checkLatex: braces and environments', () => {
  it('finds a { that is never closed', () => {
    const text = String.raw`\textbf{bold and \emph{more}`
    const [problem] = check(text).problems
    expect(problem.message).toBe('This { is never closed')
    expect(problem.from).toBe(text.indexOf('{'))
  })

  it('finds a } with no {, with a fix that deletes it', () => {
    const text = 'text } more'
    const [problem] = check(text).problems
    expect(problem.message).toBe('This } has no matching {')
    expect(problem.fixes?.[0].changes).toEqual([{ from: 5, to: 6, insert: '' }])
  })

  it('finds \\begin without \\end, and mismatched \\end', () => {
    expect(messages(check('\\begin{itemize}\n\\item a\n').problems)).toEqual(['\\begin{itemize} is never ended'])
    // Problems come in the order they appear in the file.
    expect(messages(check('\\begin{itemize}\n\\item a\n\\end{enumerate}').problems)).toEqual([
      '\\begin{itemize} is never ended',
      '\\end{enumerate} has no matching \\begin{enumerate}',
    ])
    expect(messages(check('\\begin{figure}\\begin{center}x\\end{figure}').problems)).toEqual([
      '\\begin{center} is never ended',
    ])
  })

  it('finds a verbatim environment that is never ended', () => {
    expect(messages(check('\\begin{verbatim}\ncode').problems)).toEqual(['\\begin{verbatim} is never ended'])
  })

  it('wants \\documentclass and \\begin{document} in main.tex only', () => {
    const texts = new Map([['main.tex', 'hello']])
    const context = projectContext(texts, ['main.tex'])
    expect(messages(checkLatex('hello', context, true).problems)).toEqual(['main.tex has no \\documentclass'])
    expect(checkLatex('hello', context, false).problems).toEqual([])
  })
})

describe('checkLatex: maths', () => {
  it('finds unclosed $ at a blank line and at the end', () => {
    const text = 'a $x + y\n\nnext paragraph'
    const [problem] = check(text).problems
    expect(problem.message).toBe('This $ is never closed (maths cannot run across a blank line)')
    expect(at(text, problem)).toBe('$')
    expect(messages(check('a $x').problems)).toEqual(['This $ is never closed'])
  })

  it('finds a blank line inside an equation', () => {
    expect(messages(check('\\begin{equation}\nx\n\ny\n\\end{equation}').problems)).toEqual([
      'A blank line inside an equation',
    ])
  })

  it('finds \\) and \\] without an opening', () => {
    expect(messages(check('x \\] y').problems)).toEqual(['\\] closes maths that was never opened with \\['])
  })

  it('finds maths-only characters in text, with a fix', () => {
    const text = 'file_name and a^2 and Tom & Jerry and #1'
    const problems = check(text).problems
    expect(messages(problems)).toEqual([
      '_ only works in maths',
      '^ only works in maths',
      '& only works inside a table or aligned maths',
      '# only works inside command definitions',
    ])
    expect(problems[0].fixes?.[0].changes).toEqual([{ from: 4, to: 5, insert: '\\_' }])
  })
})

describe('checkLatex: references, citations and files', () => {
  it('finds references to labels that do not exist, suggesting a near one', () => {
    const text = '\\label{fig:plot} See \\ref{fig:plt} and \\ref{nothing}.'
    const problems = check(text).problems
    expect(messages(problems)).toEqual(['There is no \\label{fig:plt} in this project', 'There is no \\label{nothing} in this project'])
    expect(problems[0].fixes?.[0]).toMatchObject({ label: 'Use “fig:plot”' })
  })

  it('finds labels in other files of the project', () => {
    expect(check('\\ref{sec:a}', { 'intro.tex': '\\section{A}\\label{sec:a}' }).problems).toEqual([])
  })

  it('finds a label defined twice', () => {
    expect(messages(check('\\label{a} \\label{a}').problems)).toEqual([
      'The label “a” is used more than once',
      'The label “a” is used more than once',
    ])
  })

  it('checks citations against .bib files, and only when there is one', () => {
    expect(check('\\cite{knuth84}').problems).toEqual([])
    const withBib = check('\\cite{knuth84, lamport}', { 'refs.bib': '@book{knuth84,\n title={TeX}}' })
    expect(messages(withBib.problems)).toEqual(['There is no source “lamport” in the bibliography'])
  })

  it('finds missing files, wrong capitals, and uses \\graphicspath', () => {
    const files = ['figures/plot.pdf', 'sections/intro.tex']
    expect(check('\\includegraphics[width=3cm]{figures/plot}\\input{sections/intro}', {}, files).problems).toEqual([])
    expect(messages(check('\\input{figures_tikz/disks.tex}', {}, files).problems)).toEqual([
      'There is no file “figures_tikz/disks.tex” in this project',
    ])
    const wrongCase = check('\\includegraphics{Figures/Plot}', {}, files).problems
    expect(messages(wrongCase)).toEqual(['“Figures/Plot” has the wrong capitals: the file is called “figures/plot.pdf”'])
    expect(check('\\graphicspath{{figures/}}\\includegraphics{plot}', {}, files).problems).toEqual([])
  })
})

describe('checkLatex: typing slips', () => {
  it('finds a repeated word, with a fix', () => {
    const text = 'This is the the end, and that that is fine.'
    const problems = check(text).problems
    expect(messages(problems)).toEqual(['“the” twice in a row'])
    expect(problems[0].fixes?.[0].changes).toEqual([{ from: 11, to: 15, insert: '' }])
  })

  it('finds straight quotes, a missing space and a space before a comma', () => {
    expect(messages(check('He said "hello" there.Then , it ended.').problems)).toEqual([
      'Straight quotes print as two closing quotes',
      'Missing space after “.”',
      'Space before “,”',
    ])
  })
})

describe('checkLatex: words for spelling', () => {
  it('collects prose words, skipping commands, maths, names and code', () => {
    const text = String.raw`\section{Speling test} with $\alpha$ and \cite{knuthh} at 3rd LaTeX NASA place.`
    expect(check(text).words.map((w) => w.word)).toEqual(['Speling', 'test', 'with', 'and', 'at', 'place'])
  })
})

describe('explainLatexError', () => {
  it('explains common errors in plain words', () => {
    expect(explainLatexError('Undefined control sequence.')?.summary).toBe('LaTeX doesn’t know a command on this line')
    expect(explainLatexError('Missing $ inserted.')?.summary).toBe('A maths-only symbol is outside maths')
    expect(explainLatexError("LaTeX Error: File `figures_tikz/disks.tex' not found.")?.summary).toBe(
      'The file “figures_tikz/disks.tex” is missing',
    )
    expect(explainLatexError('LaTeX Error: \\begin{itemize} on input line 4 ended by \\end{document}.')?.summary).toBe(
      '\\begin{itemize} is closed by \\end{document}',
    )
  })

  it('says nothing about messages it does not know', () => {
    expect(explainLatexError('Something unusual happened.')).toBeNull()
  })
})
