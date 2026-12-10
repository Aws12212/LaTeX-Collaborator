// Measures how long a real LaTeX project takes to compile on a server.
//
//   node bench/compile.mjs <server URL> <project folder> [main file] [runs]
//   node bench/compile.mjs https://collab-tex.fly.dev ../my-talk main.tex 5
//
// It creates a document, loads the project into it the way a browser would
// (text files into the shared document, figures through the upload API),
// then makes a one-line edit several times and records each compile.
//
// Two numbers per compile:
//   - pdflatex time: how long the server spent compiling, as it reports it
//   - edit to PDF:   from making the edit to the new PDF being ready, which
//                    adds the pause the server waits for typing to stop
//                    (0.7 s) and the network
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { WebsocketProvider } from 'y-websocket'
import WebSocket from 'ws'
import * as Y from 'yjs'

const [baseUrl, projectDir, mainName = 'main.tex', runsArg = '5'] = process.argv.slice(2)
if (!baseUrl || !projectDir) {
  console.error('Usage: node bench/compile.mjs <server URL> <project folder> [main file] [runs]')
  process.exit(1)
}
const runs = Number(runsArg)
const TEXT = /\.(tex|sty|cls|bib|bst|tikz|txt)$/i
const FIGURE = /\.(pdf|png|jpe?g)$/i
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Every file under `dir`, as project paths with forward slashes. */
function listFiles(dir, prefix = '') {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    const projectPath = prefix + name
    if (statSync(full).isDirectory()) return listFiles(full, `${projectPath}/`)
    return [projectPath]
  })
}

// --- Set up a document holding the project --------------------------------

const signUp = await fetch(`${baseUrl}/api/accounts`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ displayName: 'Benchmark' }),
})
const cookie = signUp.headers.get('set-cookie')?.split(';')[0]
const docId = (
  await (
    await fetch(`${baseUrl}/api/docs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ timeZone: 'UTC' }),
    })
  ).json()
).id

const doc = new Y.Doc()
const provider = new WebsocketProvider(baseUrl.replace(/^http/, 'ws') + '/ws', docId, doc, {
  WebSocketPolyfill: WebSocket,
  disableBc: true,
})
while (!provider.synced) await sleep(20)
const files = doc.getMap('files')

const all = listFiles(projectDir)
const texts = all.filter((p) => TEXT.test(p) && !p.includes('backup'))
const figures = all.filter((p) => FIGURE.test(p) && p.startsWith('figures/'))
doc.transact(() => {
  files.delete('main.tex')
  for (const projectPath of texts) {
    // The chosen main file becomes the project's main.tex; other top-level
    // .tex files would only be noise, so only include those in folders.
    if (projectPath === mainName) files.set('main.tex', new Y.Text(readFileSync(path.join(projectDir, projectPath), 'utf8')))
    else if (projectPath.includes('/')) files.set(projectPath, new Y.Text(readFileSync(path.join(projectDir, projectPath), 'utf8')))
  }
})
for (const figure of figures) {
  const upload = await fetch(`${baseUrl}/api/docs/${docId}/assets/${figure}`, {
    method: 'PUT',
    body: readFileSync(path.join(projectDir, figure)),
  })
  if (!upload.ok) throw new Error(`upload of ${figure} failed: ${upload.status}`)
}

// --- Follow the compile status stream ---------------------------------------

const statuses = []
const events = await fetch(`${baseUrl}/api/docs/${docId}/events`)
const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
;(async () => {
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    for (const match of value.matchAll(/^data: (.+)$/gm)) {
      statuses.push({ at: performance.now(), status: JSON.parse(match[1]) })
    }
  }
})().catch(() => {})

const isResult = (s) => s.status.state === 'ok' || s.status.state === 'error'

/**
 * The result of the first compile that starts after `after`. Matching on
 * "started after" (not "finished after") keeps a compile that was already
 * running from being counted as this one.
 */
async function compileStartedAfter(after, timeoutMs = 180_000) {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const start = statuses.findIndex((s) => s.at > after && s.status.state === 'compiling')
    const result = start >= 0 ? statuses.slice(start + 1).find(isResult) : undefined
    if (result) return result
    if (performance.now() > deadline) throw new Error('no compile result')
    await sleep(25)
  }
}

/** Waits until nothing has compiled for `quietMs`, so runs never overlap. */
async function quiet(quietMs = 3000) {
  for (;;) {
    const last = statuses.at(-1)
    if (last && isResult(last) && performance.now() - last.at > quietMs) return
    await sleep(100)
  }
}

// Loading the project (above) started a compile of it with no auxiliary
// files yet: the "cold" first compile. Wait for it to finish.
await quiet()
const cold = statuses.filter(isResult).at(-1)
if (cold.status.state === 'error') {
  console.error('The project does not compile:', cold.status.errors)
  process.exit(1)
}
console.log(`Server: ${baseUrl}`)
console.log(`Project: ${mainName} with ${texts.length} text files and ${figures.length} figures\n`)
console.log(`first compile:   pdflatex ${(cold.status.durationMs / 1000).toFixed(2)} s`)

// Then one-line edits, each followed by a recompile.
const main = files.get('main.tex')
const results = []
for (let i = 1; i <= runs; i++) {
  await quiet()
  const started = performance.now()
  main.insert(0, `% benchmark edit ${i}\n`)
  const result = await compileStartedAfter(started)
  const endToEnd = result.at - started
  results.push({ tex: result.status.durationMs, endToEnd })
  console.log(
    `edit ${i}:          pdflatex ${(result.status.durationMs / 1000).toFixed(2)} s, ` +
      `edit to PDF ${(endToEnd / 1000).toFixed(2)} s`,
  )
}

const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
console.log(
  `\nmedian after an edit: pdflatex ${(median(results.map((r) => r.tex)) / 1000).toFixed(2)} s, ` +
    `edit to PDF ${(median(results.map((r) => r.endToEnd)) / 1000).toFixed(2)} s`,
)
provider.destroy()
process.exit(0)
