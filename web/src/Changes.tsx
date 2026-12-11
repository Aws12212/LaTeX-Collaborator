import { useEffect, useState } from 'react'
import { fetchChanges, type Version, type VersionChanges } from './account'

interface ChangesProps {
  docId: string
  version: Version
  /** How to name a version, e.g. “Draft” or Sat, 5 Dec. */
  describe: (version: Pick<Version, 'kind' | 'day' | 'name'>) => string
}

// Each person gets a colour from this list, chosen from their account ID so
// it stays the same every time.
const AUTHOR_COLORS = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#0891b2', '#dc2626', '#65a30d']

function colorOf(authorId: string | null): string {
  if (authorId === null) return '#6b7280'
  let hash = 0
  for (const char of authorId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return AUTHOR_COLORS[hash % AUTHOR_COLORS.length]
}

function characters(count: number): string {
  return count === 1 ? '1 character' : `${count.toLocaleString()} characters`
}

/** What changed in one version, and who changed it. */
export function Changes({ docId, version, describe }: ChangesProps) {
  const [changes, setChanges] = useState<VersionChanges | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setChanges(null)
    setError(null)
    fetchChanges(docId, version.id)
      .then((result) => !cancelled && setChanges(result))
      .catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)))
    return () => {
      cancelled = true
    }
  }, [docId, version.id])

  if (error) {
    return (
      <p className="alert alert-error" role="alert">
        {error}
      </p>
    )
  }
  if (!changes) return <p className="muted">Loading…</p>

  const names = new Map(changes.authors.map((author) => [author.id, author.name ?? 'Unknown']))
  const nameOf = (id: string | null) => (id === null ? 'Unknown' : (names.get(id) ?? 'Unknown'))

  return (
    <div className="changes">
      <p className="muted changes-intro">
        {changes.base
          ? `Compared with ${describe(changes.base)}, the ${changes.base.kind === 'daily' ? 'daily save' : 'saved version'} before it.`
          : 'This is the oldest of its kind, so everything in it counts as added.'}
      </p>

      {changes.files.length === 0 ? (
        <p className="muted">No changes to the text files.</p>
      ) : (
        <>
          <section className="dialog-section">
            <h3>Who changed what</h3>
            <ul className="list change-authors">
              {changes.authors.map((author) => (
                <li key={author.id ?? 'unknown'}>
                  <span className="list-main">
                    <span className="author-dot" style={{ backgroundColor: colorOf(author.id) }} aria-hidden="true" />
                    {author.id === null ? 'Unknown' : author.name}
                    {author.id === null && (
                      <span className="history-meta">from before changes were tracked, or by a guest who left</span>
                    )}
                  </span>
                  <span className="change-counts">
                    <span className="count-added">+{characters(author.added)}</span>{' '}
                    <span className="count-removed">−{characters(author.removed)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>

          {changes.files.map((file) => (
            <section className="dialog-section" key={file.path}>
              <h3 className="change-file">
                {file.path}{' '}
                {file.status !== 'changed' && <span className="tag">{file.status === 'added' ? 'new file' : 'deleted'}</span>}
              </h3>
              <pre className="diff">
                {file.segments.map((segment, index) => {
                  if (segment.type === 'skip') {
                    return (
                      <span key={index} className="diff-skip">
                        ⋯ {segment.lines} unchanged {segment.lines === 1 ? 'line' : 'lines'} ⋯
                      </span>
                    )
                  }
                  if (segment.type === 'same') return <span key={index}>{segment.text}</span>
                  const color = colorOf(segment.author)
                  const Tag = segment.type === 'added' ? 'ins' : 'del'
                  return (
                    <Tag
                      key={index}
                      className={`diff-${segment.type}`}
                      style={{ '--author': color } as React.CSSProperties}
                      title={`${segment.type === 'added' ? 'Added' : 'Removed'} by ${nameOf(segment.author)}`}
                    >
                      {segment.text}
                    </Tag>
                  )
                })}
              </pre>
            </section>
          ))}
        </>
      )}
    </div>
  )
}
