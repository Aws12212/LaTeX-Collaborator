// Measures how quickly an edit reaches everyone else in a document, as the
// number of people editing it at once grows.
//
//   node bench/sync.mjs <server URL> [editors…]
//   node bench/sync.mjs http://localhost:4000 2 10 25 50
//   node bench/sync.mjs https://collab-tex.fly.dev 2 10 25 50 100
//
// For each number of editors it creates a fresh document, connects that many
// simulated editors (real clients, speaking the same protocol as the
// browser), and has each one make an edit every half second, about as often
// as a person typing in bursts. Every edit carries a marker holding the time
// it was made; each other editor records when the marker arrives.
//
// The editors are spread over several worker threads. With many editors, each
// one receiving everyone else's edits is a lot of work, and running them all
// on one thread made the benchmark itself the bottleneck rather than the
// server. Times are taken from the shared system clock (performance.timeOrigin
// + performance.now()), so they compare across threads.
import os from 'node:os'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

const EDIT_INTERVAL_MS = 500 // each editor makes an edit this often
const DURATION_MS = 15_000 // how long each run edits for
const SETTLE_MS = 4_000 // time after the last edit for deliveries to land
const FILE = 'bench.tex'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const clock = () => performance.timeOrigin + performance.now()

async function waitFor(condition, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}

if (isMainThread) {
  await main()
} else {
  await worker()
}

// --- One worker thread: a group of editors ----------------------------------

async function worker() {
  const { WebsocketProvider } = await import('y-websocket')
  const { default: WebSocket } = await import('ws')
  const Y = await import('yjs')
  process.setMaxListeners(0) // each provider adds an exit listener

  const { wsUrl, docId, first, count, total, createFile } = workerData
  const editors = []
  for (let i = 0; i < count; i++) {
    const doc = new Y.Doc()
    const provider = new WebsocketProvider(wsUrl, docId, doc, { WebSocketPolyfill: WebSocket, disableBc: true })
    editors.push({ index: first + i, doc, provider, files: doc.getMap('files') })
  }
  await waitFor(() => editors.every((e) => e.provider.synced), 'editors to connect')
  if (createFile) editors[0].files.set(FILE, new Y.Text(''))
  await waitFor(() => editors.every((e) => e.files.get(FILE) instanceof Y.Text), 'the shared file')

  const latencies = []
  for (const editor of editors) {
    editor.files.get(FILE).observe((event) => {
      if (event.transaction.local) return // your own edit, not a delivery
      const now = clock()
      for (const change of event.delta) {
        if (typeof change.insert !== 'string') continue
        for (const match of change.insert.matchAll(/⟨([\d.]+)⟩/g)) latencies.push(now - Number(match[1]))
      }
    })
  }

  parentPort.postMessage({ type: 'ready' })
  const { startAt } = await new Promise((resolve) => parentPort.once('message', resolve))

  // Everyone starts together, each on their own staggered rhythm.
  let edits = 0
  const stopAt = startAt + DURATION_MS
  await sleep(Math.max(0, startAt - clock()))
  const timers = editors.map((editor) =>
    setTimeout(() => {
      editor.timer = setInterval(() => {
        if (clock() >= stopAt) return
        const text = editor.files.get(FILE)
        text.insert(text.length, `⟨${clock().toFixed(2)}⟩ `)
        edits++
      }, EDIT_INTERVAL_MS)
    }, (editor.index * EDIT_INTERVAL_MS) / total),
  )
  await sleep(stopAt - clock() + SETTLE_MS)
  timers.forEach(clearTimeout)
  editors.forEach((e) => clearInterval(e.timer))

  const finalText = editors[0].files.get(FILE).toString()
  const converged = editors.every((e) => e.files.get(FILE).toString() === finalText)
  for (const e of editors) {
    e.provider.destroy()
    e.doc.destroy()
  }
  parentPort.postMessage({ type: 'done', edits, latencies, converged, textLength: finalText.length })
}

// --- The main thread: one run per editor count ------------------------------

async function main() {
  const [baseUrl, ...counts] = process.argv.slice(2)
  if (!baseUrl) {
    console.error('Usage: node bench/sync.mjs <server URL> [editors…]')
    process.exit(1)
  }
  const editorCounts = counts.length ? counts.map(Number) : [2, 10, 25, 50]
  const wsUrl = baseUrl.replace(/^http/, 'ws') + '/ws'
  const threads = Math.max(1, os.cpus().length - 1)

  async function createDocument() {
    const signUp = await fetch(`${baseUrl}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Benchmark' }),
    })
    const cookie = signUp.headers.get('set-cookie')?.split(';')[0]
    if (!cookie) throw new Error(`could not create an account (${signUp.status})`)
    const created = await fetch(`${baseUrl}/api/docs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ timeZone: 'UTC' }),
    })
    if (!created.ok) throw new Error(`could not create a document (${created.status})`)
    return (await created.json()).id
  }

  async function run(total) {
    const docId = await createDocument()
    const groups = Math.min(threads, total)
    const workers = []
    let first = 0
    for (let g = 0; g < groups; g++) {
      const count = Math.floor(total / groups) + (g < total % groups ? 1 : 0)
      workers.push(
        new Worker(new URL(import.meta.url), {
          workerData: { wsUrl, docId, first, count, total, createFile: g === 0 },
        }),
      )
      first += count
      // The first group creates the shared file; let it finish connecting first.
      if (g === 0) await new Promise((resolve) => workers[0].once('message', resolve))
    }
    const ready = workers.slice(1).map((w) => new Promise((resolve) => w.once('message', resolve)))
    await Promise.all(ready)

    const done = workers.map((w) => new Promise((resolve) => w.once('message', resolve)))
    const startAt = clock() + 500
    workers.forEach((w) => w.postMessage({ startAt }))
    const results = await Promise.all(done)
    await Promise.all(workers.map((w) => w.terminate()))

    const edits = results.reduce((sum, r) => sum + r.edits, 0)
    const latencies = results.flatMap((r) => r.latencies).sort((a, b) => a - b)
    const pct = (p) => latencies[Math.max(0, Math.min(latencies.length - 1, Math.ceil((p / 100) * latencies.length) - 1))]
    return {
      total,
      edits,
      expectedEdits: total * Math.floor(DURATION_MS / EDIT_INTERVAL_MS),
      delivered: latencies.length,
      expected: edits * (total - 1),
      converged: results.every((r) => r.converged) && new Set(results.map((r) => r.textLength)).size === 1,
      p50: pct(50),
      p95: pct(95),
      p99: pct(99),
      max: latencies.at(-1),
    }
  }

  const ms = (value) => (Number.isFinite(value) ? `${value.toFixed(0)} ms` : 'n/a')
  console.log(`Server: ${baseUrl}`)
  console.log(`Each editor edits every ${EDIT_INTERVAL_MS} ms for ${DURATION_MS / 1000} s; editors spread over ${threads} threads.\n`)
  console.log('editors  edits made     delivered          same text  median   p95      p99      max')
  for (const total of editorCounts) {
    const r = await run(total)
    console.log(
      [
        String(r.total).padEnd(7),
        `${r.edits}/${r.expectedEdits}`.padEnd(13),
        `${r.delivered}/${r.expected}`.padEnd(18),
        (r.converged ? 'yes' : 'NO').padEnd(10),
        ms(r.p50).padEnd(8),
        ms(r.p95).padEnd(8),
        ms(r.p99).padEnd(8),
        ms(r.max),
      ].join(' '),
    )
  }
  process.exit(0)
}
