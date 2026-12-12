// Plain-English explanations for pdflatex's error messages, which are famous
// for being cryptic ("Missing $ inserted" usually means an underscore in
// normal text). Shown under each compile error in the preview.

export interface Explanation {
  /** What went wrong, in plain words. */
  summary: string
  /** How to fix it. */
  hint: string
}

type Rule = [RegExp, (match: RegExpMatchArray) => Explanation]

const RULES: Rule[] = [
  [/Undefined control sequence/, () => ({
    summary: 'LaTeX doesn’t know a command on this line',
    hint: 'Check its spelling (commands are case-sensitive), or add the \\usepackage that provides it.',
  })],
  [/Missing \$ inserted/, () => ({
    summary: 'A maths-only symbol is outside maths',
    hint: 'Usually _ or ^ in normal text. Put the formula in $...$, or write \\_ for an underscore.',
  })],
  [/File [`'‘]?(.+?)['’]? not found/, (m) => ({
    summary: `The file “${m[1]}” is missing`,
    hint: 'Upload it, or check the folder, spelling and capitals. File names on the server are case-sensitive.',
  })],
  [/Environment (\S+) undefined/, (m) => ({
    summary: `LaTeX doesn’t know the environment “${m[1]}”`,
    hint: 'Check its spelling, or add the \\usepackage that provides it.',
  })],
  [/\\begin\{(.+?)\}.* ended by \\end\{(.+?)\}/, (m) => ({
    summary: `\\begin{${m[1]}} is closed by \\end{${m[2]}}`,
    hint: `Every \\begin needs its own \\end, in the right order. Look for a missing \\end{${m[1]}}.`,
  })],
  [/\\begin\{document\} ended by \\end\{(.+?)\}|Missing \\begin\{document\}/, () => ({
    summary: 'Text appears before \\begin{document}, or it is missing',
    hint: 'Only settings (\\usepackage, \\title, ...) may come before \\begin{document}.',
  })],
  [/Missing \} inserted|Extra \{|Missing \{ inserted/, () => ({
    summary: 'The braces { } don’t match up',
    hint: 'Look for a { without its } (or the other way round) on or just before this line.',
  })],
  [/Extra \}, or forgotten|Too many \}'s/, () => ({
    summary: 'There is a } without a matching {',
    hint: 'Delete the extra }, or add the { it should close.',
  })],
  [/Runaway argument|Paragraph ended before (\S+) was complete/, () => ({
    summary: 'A command’s argument is never closed',
    hint: 'A } is probably missing; the argument ran into the next paragraph.',
  })],
  [/Misplaced alignment tab character &/, () => ({
    summary: '& used outside a table',
    hint: 'Write \\& to print an ampersand. & only separates columns in tables and aligned maths.',
  })],
  [/Can be used only in preamble/, () => ({
    summary: 'A setup command is after \\begin{document}',
    hint: 'Move \\usepackage and similar commands above \\begin{document}.',
  })],
  [/Option clash for package (\S+)/, (m) => ({
    summary: `The package ${m[1]} is loaded twice with different options`,
    hint: 'Load it once, with all the options together.',
  })],
  [/Missing number, treated as zero/, () => ({
    summary: 'A number or length was expected but not found',
    hint: 'Check commands like \\vspace{...} or \\includegraphics[width=...] have a value.',
  })],
  [/Illegal unit of measure/, () => ({
    summary: 'A length has no unit',
    hint: 'Write lengths with a unit, like 2cm, 10pt or 0.5\\textwidth.',
  })],
  [/There's no line here to end/, () => ({
    summary: '\\\\ (new line) is used where there is no line',
    hint: 'Remove the \\\\ at the start of a paragraph, or use a blank line to start a new paragraph.',
  })],
  [/Double subscript|Double superscript/, () => ({
    summary: 'Two subscripts or superscripts in a row',
    hint: 'Group them with braces: write x_{i_1} instead of x_i_1.',
  })],
  [/Font .* not found|Font .* not loadable/, () => ({
    summary: 'A font isn’t installed on the server',
    hint: 'Choose a different font or package; the server has a standard TeX Live without extra fonts.',
  })],
  [/LaTeX Error: Unknown option `?(.+?)'? for/, (m) => ({
    summary: `A package doesn’t know the option “${m[1]}”`,
    hint: 'Check the spelling of the option in \\usepackage[...].',
  })],
  [/LaTeX Error: Command (\S+) already defined/, (m) => ({
    summary: `${m[1]} is defined twice`,
    hint: 'Use \\renewcommand to change an existing command, or pick another name.',
  })],
  [/timed out|took too long/i, () => ({
    summary: 'The compile took too long and was stopped',
    hint: 'Very large images or an endless loop in a macro can cause this.',
  })],
]

/** A plain-English explanation of a pdflatex error message, if we have one. */
export function explainLatexError(message: string): Explanation | null {
  for (const [pattern, explain] of RULES) {
    const match = pattern.exec(message)
    if (match) return explain(match)
  }
  return null
}
