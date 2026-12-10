// The SQLite database holding accounts, documents and their owners.
//
// The database is one file next to the documents. Its structure is built up
// by migrations: numbered steps that each run once, in order. SQLite keeps the
// number of the last step that ran in `PRAGMA user_version`, so on startup the
// server runs only the steps this database has not had yet. To change the
// structure later, add a new step at the end; never edit one that has run.
import { DatabaseSync } from 'node:sqlite'

const MIGRATIONS: string[] = [
  // 1: accounts, documents, owners
  `
  CREATE TABLE accounts (
    id           TEXT PRIMARY KEY,           -- public; shown to other people
    key_hash     TEXT NOT NULL UNIQUE,       -- SHA-256 of the secret key
    display_name TEXT NOT NULL,
    email        TEXT UNIQUE,                -- empty until email accounts exist
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE documents (
    id          TEXT PRIMARY KEY,
    created_by  TEXT NOT NULL REFERENCES accounts(id),
    time_zone   TEXT NOT NULL,               -- e.g. America/Toronto
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE document_owners (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    account_id  TEXT NOT NULL REFERENCES accounts(id),
    granted_by  TEXT REFERENCES accounts(id), -- empty for the creator
    granted_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (document_id, account_id)
  );
  `,

  // 2: version history
  `
  CREATE TABLE versions (
    id          INTEGER PRIMARY KEY,         -- numbered automatically
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('daily', 'checkpoint')),
    day         TEXT,                        -- daily saves: 'YYYY-MM-DD' in the document's time zone
    name        TEXT,                        -- checkpoints: the name someone gave it
    created_by  TEXT REFERENCES accounts(id), -- checkpoints: who saved it (empty if the server did)
    saved_at    INTEGER NOT NULL,            -- milliseconds since 1970, as JavaScript's Date.now()
    pinned      INTEGER NOT NULL DEFAULT 0,  -- 1 if an owner pinned this checkpoint
    state       BLOB NOT NULL,               -- the whole document at that moment
    CHECK ((kind = 'daily') = (day IS NOT NULL)),
    CHECK ((kind = 'checkpoint') = (name IS NOT NULL))
  );

  -- At most one daily save per document per day. Checkpoints have no day
  -- (NULL), and NULLs never clash in a UNIQUE index, so they are unaffected.
  CREATE UNIQUE INDEX versions_one_per_day ON versions (document_id, day);
  `,
]

export type Database = DatabaseSync

/** Opens (or creates) the database at `file` and brings its structure up to date. */
export function openDatabase(file: string): Database {
  const db = new DatabaseSync(file)
  // Lets reads carry on while a write is happening.
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL')
  // SQLite does not check REFERENCES unless asked to.
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)
  return db
}

function migrate(db: Database): void {
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  for (let step = current; step < MIGRATIONS.length; step++) {
    // All or nothing: a step that fails halfway leaves the database as it was.
    transaction(db, () => {
      db.exec(MIGRATIONS[step])
      db.exec(`PRAGMA user_version = ${step + 1}`)
    })
  }
}

/** Runs `work` so that either all of its changes are saved or none are. */
export function transaction<T>(db: Database, work: () => T): T {
  db.exec('BEGIN')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}
