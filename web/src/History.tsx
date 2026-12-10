import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import {
  ApiError,
  deleteVersion,
  fetchVersions,
  pinVersion,
  restoreVersion,
  saveVersion,
  type Version,
  type VersionList,
} from './account'
import type { Session } from './session'

interface HistoryProps {
  docId: string
  session: Session
  onClose: () => void
}

/** "2026-12-05" → "Sat, 5 Dec" in the viewer's language. */
function formatDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  })
}

/** A moment in the viewer's own time zone. */
function formatTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** The checkpoint a new save would push out, or null if there is room. */
function wouldRemove(list: VersionList): Version | 'all-pinned' | null {
  const checkpoints = list.versions.filter((v) => v.kind === 'checkpoint')
  if (checkpoints.length < list.limits.checkpoints) return null
  const unpinned = checkpoints.filter((v) => !v.pinned).sort((a, b) => a.savedAt - b.savedAt)
  return unpinned[0] ?? 'all-pinned'
}

export function History({ docId, session, onClose }: HistoryProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [list, setList] = useState<VersionList | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')

  useEffect(() => {
    dialogRef.current?.showModal()
  }, [])

  const load = useCallback(async () => {
    try {
      setList(await fetchVersions(docId))
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setUnavailable(true)
      else setError(err instanceof Error ? err.message : String(err))
    }
  }, [docId])

  // Fetch now, and again whenever anyone changes the versions.
  useEffect(() => {
    void load()
    return session.onInfoChange(() => void load())
  }, [session, load])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  function onSave(event: FormEvent) {
    event.preventDefault()
    if (!list || !name.trim()) return
    const removing = wouldRemove(list)
    if (removing === 'all-pinned') {
      setError('Every saved version is pinned. An owner must unpin or delete one before you can save another.')
      return
    }
    if (
      removing &&
      !window.confirm(
        `There are already ${list.limits.checkpoints} saved versions. Saving this one removes the oldest, “${removing.name}”. Continue?`,
      )
    ) {
      return
    }
    void run(async () => {
      const result = await saveVersion(docId, name)
      setName('')
      setNotice(result.removed ? `Saved. The oldest saved version, “${result.removed}”, was removed.` : 'Saved.')
    })
  }

  function onRestore(version: Version) {
    const what = version.kind === 'daily' ? `the end of ${formatDay(version.day!)}` : `“${version.name}”`
    if (
      !window.confirm(
        `Change every file back to ${what}, for everyone? The current text is saved first, so you can undo this.`,
      )
    ) {
      return
    }
    void run(async () => {
      await restoreVersion(docId, version.id)
      setNotice(`Restored ${what}. To undo, restore “Before restoring …”.`)
    })
  }

  const checkpoints = list?.versions.filter((v) => v.kind === 'checkpoint') ?? []
  const daily = list?.versions.filter((v) => v.kind === 'daily') ?? []

  return (
    <dialog ref={dialogRef} className="people history" onClose={onClose} aria-labelledby="history-title">
      <div className="people-head">
        <h2 id="history-title">Version history</h2>
        <button className="button" onClick={() => dialogRef.current?.close()}>
          Close
        </button>
      </div>

      {error && (
        <p className="people-error" role="alert">
          {error}
        </p>
      )}
      {notice && !error && (
        <p className="history-notice" role="status">
          {notice}
        </p>
      )}

      {unavailable ? (
        <p className="muted">
          This document was made before documents had owners, so it has no version history. Create a
          new document to have it.
        </p>
      ) : !list ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          <section>
            <h3>Save this version</h3>
            <form className="signin-row" onSubmit={onSave}>
              <input
                className="name"
                aria-label="Name for this version"
                placeholder="e.g. Draft sent for review"
                value={name}
                maxLength={60}
                onChange={(event) => setName(event.target.value)}
              />
              <button className="button button-primary" disabled={busy || !name.trim()}>
                Save
              </button>
            </form>
          </section>

          <section>
            <h3>
              Saved versions{' '}
              <span className="muted">
                ({checkpoints.length} of {list.limits.checkpoints})
              </span>
            </h3>
            {checkpoints.length === 0 ? (
              <p className="muted">None yet. Save one before a big change.</p>
            ) : (
              <ul className="people-list">
                {checkpoints.map((version) => (
                  <li key={version.id}>
                    <span>
                      {version.pinned && (
                        <span className="tag" title="Never removed automatically">
                          pinned
                        </span>
                      )}{' '}
                      {version.name}
                      <span className="history-meta">
                        {version.createdBy ? version.createdBy.displayName : 'Saved automatically'} ·{' '}
                        {formatTime(version.savedAt)}
                      </span>
                    </span>
                    <span className="history-actions">
                      <button className="link" disabled={busy} onClick={() => onRestore(version)}>
                        Restore
                      </button>
                      {list.canManage && (
                        <>
                          <button
                            className="link"
                            disabled={busy}
                            onClick={() => void run(() => pinVersion(docId, version.id, !version.pinned))}
                          >
                            {version.pinned ? 'Unpin' : 'Pin'}
                          </button>
                          <button
                            className="link"
                            disabled={busy}
                            onClick={() => {
                              if (window.confirm(`Delete “${version.name}” for everyone?`)) {
                                void run(() => deleteVersion(docId, version.id))
                              }
                            }}
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h3>Daily saves</h3>
            <p className="muted">
              The last work of each of the last {list.limits.daily} days with edits, saved automatically.
            </p>
            {daily.length === 0 ? (
              <p className="muted">None yet. Today’s appears once the document is edited.</p>
            ) : (
              <ul className="people-list">
                {daily.map((version) => (
                  <li key={version.id}>
                    <span>
                      {formatDay(version.day!)}
                      <span className="history-meta">last saved {formatTime(version.savedAt)}</span>
                    </span>
                    <button className="link" disabled={busy} onClick={() => onRestore(version)}>
                      Restore
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <p className="muted">Restoring changes the text files only; uploaded figures stay as they are.</p>
        </>
      )}
    </dialog>
  )
}
