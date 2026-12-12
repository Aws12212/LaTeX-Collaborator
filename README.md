# TeXjam

A real-time collaborative LaTeX and Beamer editor (called collab-tex in
the code). Open a link, share it, and
everyone edits the same document with a live PDF preview.

**Try it: [texjam.com](https://texjam.com)**

![Two people editing a Beamer talk: Robin's selection is highlighted in the editor, and the compiled slides are on the right](docs/screenshot.png)

## Run it

Requires Node.js 24+ and a TeX distribution with `pdflatex` on the PATH
(without TeX, editing works but there is no preview).

```bash
npm install
npm run dev
```

Then open http://localhost:5173. On this machine Node.js is a portable copy in
`.tools/node`, so run `dev.cmd` instead, or put `.tools\node` on your PATH.

```bash
npm test          # server tests; the pdflatex ones skip if TeX is missing
npm run typecheck
```

## How it works

```
browser ── WebSocket /ws/:doc ──────────▶ Room (one per document)
  CodeMirror + Yjs replica                 Yjs replica, presence, sockets
                                             │ on change
browser ◀─ SSE /api/docs/:doc/events ──── Compiler ──▶ pdflatex
browser ── GET /api/docs/:doc/pdf ──────▶ latest PDF (kept in memory)
```

- **Sync.** Each browser and the server hold a replica of the document as a
  CRDT (Yjs). Edits are exchanged as small updates and merge without conflicts,
  including edits made offline. `server/src/room.ts` implements the sync and
  presence protocol directly on top of `ws`.
- **Projects.** A document is a project: `main.tex` plus any number of other
  text files (`.tex`, `.sty`, `.bib`, ...) in folders, each one a shared text
  inside the CRDT, and uploaded figures (PDF, PNG, JPEG), which are stored on
  disk by `server/src/assets.ts` and only listed in the CRDT. Add them with
  "Add files" or "Add folder" in the file list.
- **Untrusted file names.** File names come from browsers and become paths on
  the server, so `shared/project.ts` defines one strict rule for what a path
  may be (no `..`, absolute paths, hidden files or unknown types). It is
  checked at every point a name reaches the disk.
- **Persistence.** `server/src/store.ts` writes each document's state to
  `data/docs/` shortly after it changes, atomically (temp file, then rename).
  Rooms are loaded on demand and evicted when the last person leaves.
- **Compiling.** The server, not each browser, decides when to compile: one
  compile per pause in typing however many people are editing, skipped when the
  source has not changed, with a cap on concurrent TeX processes
  (`server/src/compiler.ts`). Results are pushed to every browser over
  Server-Sent Events.
- **Running TeX safely.** A document is a program, so `server/src/latex.ts`
  runs `pdflatex` with as little power as possible: a fixed argument list,
  shell escape disabled, a timeout, only an allowlisted set of environment
  variables (so server secrets never reach TeX), and TeX Live's "paranoid"
  file access, which stops a document reading or writing anything outside its
  own folder, such as other people's documents. MiKTeX ignores that last
  setting, so use TeX Live anywhere the server is public.
- **Version history.** Documents with owners keep the last state of each of
  their last 7 days with edits, plus up to 20 named checkpoints (pinned ones
  are never removed automatically), in SQLite. A day is decided in the
  document's time zone. Restoring is an edit going forward, not a rewind: the
  current files are changed to the old contents, which syncs to everyone, and
  the text from just before is saved first so a restore can be undone.
- **Who changed what.** Every character in a Yjs text has an ID (which
  replica made it, and a counter). As edits arrive, `server/src/room.ts`
  records which account's connection inserted or deleted each range of IDs,
  and `server/src/attribution.ts` stores those ranges in SQLite. For any saved
  version, `server/src/changes.ts` compares it with the version before it,
  character by character using those IDs, and credits each addition and
  removal to a person. History shows the totals per person and each file's
  changes in that person's colour.
- **Accounts.** Everyone starts as a guest, identified by a random key in an
  HttpOnly cookie (only its SHA-256 hash is stored). A guest can add an email
  and password to keep the account and log in on other devices; each login is
  a separate session that can be signed out on its own. Passwords are hashed
  with scrypt. Login gives the same answer for an unknown email and a wrong
  password, and is rate-limited per address and per email. Confirmation and
  reset links are single-use tokens (stored hashed) and are built from the
  configured `PUBLIC_URL`, never from the request's Host header.
- **Finding mistakes before compiling.** `shared/latexCheck.ts` reads the
  source the way TeX does (comments, commands, braces, environments, maths)
  and reports unclosed braces and maths, mismatched `\begin`/`\end`, `_` or
  `&` outside maths and tables, references to labels, citations or files that
  don't exist (with "did you mean" fixes), and typing slips. Prose words are
  spell-checked against an English Hunspell dictionary in a Web Worker, so
  typing never waits. Problems are underlined in the editor, with one-click
  fixes, and listed under it. Compile errors from pdflatex are explained in
  plain English (`shared/latexErrors.ts`).
- **Removing people.** Anyone with the link can open a document, unless an
  owner removes them or locks it (`server/src/members.ts`). A removed account
  is disconnected at once (a WebSocket close code tells the browser why, so
  it stops reconnecting) and refused everywhere after, by HTTP and WebSocket
  alike. A locked document opens only for people who joined before or whom an
  owner let in by ID, which also stops a removed guest coming back as a new
  one. The server checks that each person's presence names their own
  account, so nobody can pose as someone else to get them removed.
- **Time zones.** Picked by typing a city or country. Countries come from the
  IANA time zone database's `zone.tab` (public domain), turned into
  `web/src/timeZoneCountries.ts` by `scripts/generate-time-zones.mjs`.
- **Deployment.** The server runs in a container (`Dockerfile`) with TeX Live,
  as an unprivileged user, on one machine with a persistent volume for data.
  CI builds the image, runs the test suite inside it against real TeX Live,
  and checks the built server starts.

## Performance

Measured on 9 December 2026 against the live server (Fly.io, Toronto: one
shared CPU, 512 MB of memory), from a PC in Canada about 65 ms away (TCP
connect time). The benchmarks are in `bench/` and can be pointed at any
server.

**Sync speed.** Every editor makes an edit every half second for 15 seconds,
and every other editor records when each edit arrives
(`node bench/sync.mjs https://collab-tex.fly.dev 2 10 25 50`):

| Editors at once | Edits per second | Delivered | Median | p95 | p99 |
|---|---|---|---|---|---|
| 2 | 4 | 57 / 57 | 81 ms | 101 ms | 102 ms |
| 10 | 19 | 2,556 / 2,556 | 80 ms | 86 ms | 102 ms |
| 25 | 47 | 17,040 / 17,040 | 81 ms | 93 ms | 105 ms |
| 50 | 94 | 69,188 / 69,188 | 91 ms | 153 ms | 188 ms |

Every edit reached every other editor, and all copies of the document ended up
identical. About 65 ms of each delay is the network; the server adds roughly
15 ms up to 25 editors. Past 50 editors the test PC itself could no longer keep
up (each simulated editor applies everyone else's edits), so those runs measure
the test rather than the server and are not reported.

**Compile time** for the 39-page Beamer talk this project was first used for
(`node bench/compile.mjs https://collab-tex.fly.dev <folder> main.tex 5`):

| Project | First compile | After an edit: pdflatex | After an edit: edit to new PDF |
|---|---|---|---|
| 39 pages, 25 PDF figures | 5.8 s | 2.65 s | 3.4 s |
| 38 pages, 22 TikZ figures | 7.2 s | 3.8 s | 4.6 s |

"Edit to new PDF" adds the 0.7 s the server waits for typing to pause, and the
network. The first compile is slower because, without auxiliary files yet,
pdflatex runs twice to settle the slide navigation.

## Deploying to Fly.io

One-time setup, with the [`fly` command-line tool](https://fly.io/docs/flyctl/install/)
installed and signed in:

```bash
fly launch --no-deploy
```

```bash
fly volumes create collab_tex_data --region yyz --size 1
```

Then, to deploy (and after every change):

```bash
fly deploy
```

**Email.** Without settings, account emails are printed to the server log
(`fly logs`). To send them for real, make an account at
[Resend](https://resend.com), then:

```bash
fly secrets set RESEND_API_KEY=<your key> MAIL_FROM="TeXjam <you@your-domain>"
```

Until you verify a domain with Resend, it only delivers to your own address.

## Not done yet

- **Read-only access.** Everyone who can open a document can edit it; there
  is no "view only" role yet.
- **File management.** Files can be added and deleted but not renamed or
  moved, and figures cannot be previewed on their own.
- **Extra fonts.** The image leaves out `texlive-fonts-extra` to stay small,
  so packages such as FiraSans are not available.
