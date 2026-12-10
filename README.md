# collab-tex

A real-time collaborative LaTeX and Beamer editor. Open a link, share it, and
everyone edits the same document with a live PDF preview.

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
- **Time zones.** Picked by typing a city or country. Countries come from the
  IANA time zone database's `zone.tab` (public domain), turned into
  `web/src/timeZoneCountries.ts` by `scripts/generate-time-zones.mjs`.
- **Deployment.** The server runs in a container (`Dockerfile`) with TeX Live,
  as an unprivileged user, on one machine with a persistent volume for data.
  CI builds the image, runs the test suite inside it against real TeX Live,
  and checks the built server starts.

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

## Not done yet

- **Accounts and permissions.** Anyone with a document's link can edit it.
- **File management.** Files can be added and deleted but not renamed or
  moved, and figures cannot be previewed on their own.
- **Extra fonts.** The image leaves out `texlive-fonts-extra` to stay small,
  so packages such as FiraSans are not available.
