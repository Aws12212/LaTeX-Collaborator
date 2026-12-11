import { useEffect, useRef, useState } from 'react'
import { type Account, changeTimeZone, type DocInfo, makeOwner, removeOwner } from './account'
import { Icon } from './Icon'
import type { Peer } from './session'
import { TimeZonePicker } from './TimeZonePicker'

interface PeopleProps {
  docId: string
  account: Account
  info: DocInfo | null
  peers: Peer[]
  /** Fetches the owners and settings again after a change. */
  onChanged: () => Promise<void>
  onClose: () => void
}

/** The Share dialog: the link, owners, who is here, and document settings. */
export function People({ docId, account, info, peers, onChanged, onClose }: PeopleProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    dialogRef.current?.showModal()
  }, [])

  const canManage = info?.youAreOwner ?? false
  const ownerIds = new Set(info?.owners.map((owner) => owner.id))
  // Each account once, even if open in several tabs; you are listed first.
  const present = peers.filter(
    (peer, index) => peer.accountId && peers.findIndex((other) => other.accountId === peer.accountId) === index,
  )

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(location.href)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      window.prompt('Copy this link to share the document:', location.href)
    }
  }

  return (
    <dialog ref={dialogRef} className="dialog" onClose={onClose} aria-labelledby="share-title">
      <div className="dialog-head">
        <h2 id="share-title">Share</h2>
        <button className="button button-icon button-ghost" aria-label="Close" onClick={() => dialogRef.current?.close()}>
          <Icon name="close" />
        </button>
      </div>

      <section className="dialog-section">
        <p className="hint">Anyone with this link can open and edit the document.</p>
        <div className="input-row">
          <input className="input" readOnly value={location.href} aria-label="Document link" onFocus={(e) => e.target.select()} />
          <button className="button button-primary" onClick={() => void copyLink()}>
            <Icon name={copied ? 'check' : 'copy'} /> {copied ? 'Copied' : 'Copy link'}
          </button>
        </div>
      </section>

      {error && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}

      {info && !info.hasOwners ? (
        <p className="hint">
          This document was made before documents had owners, so everyone with the link can do everything.
          Create a new document to have owners.
        </p>
      ) : (
        <>
          <section className="dialog-section">
            <h3>Owners</h3>
            <p className="hint">Owners can change settings, manage saved versions and choose other owners.</p>
            <ul className="list">
              {info?.owners.map((owner) => (
                <li key={owner.id}>
                  <span className="list-main">
                    {owner.displayName}
                    {owner.id === account.id && <span className="muted"> (you)</span>}
                    <span className="tag" title="Account ID">
                      {owner.id.slice(0, 4)}
                    </span>
                  </span>
                  {/* The last owner cannot be removed, so offer it only when there are others. */}
                  {canManage && info.owners.length > 1 && (
                    <button
                      className="link"
                      disabled={busy}
                      onClick={() => {
                        const you = owner.id === account.id
                        if (you && !window.confirm('Remove yourself as an owner?')) return
                        void run(() => removeOwner(docId, owner.id))
                      }}
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section className="dialog-section">
            <h3>Here now</h3>
            <ul className="list">
              {present.map((peer) => (
                <li key={peer.clientId}>
                  <span className="list-main">
                    <span className="dot" style={{ backgroundColor: peer.color }} />
                    {peer.name}
                    {peer.isSelf && <span className="muted"> (you)</span>}
                    <span className="tag" title="Account ID">
                      {peer.accountId!.slice(0, 4)}
                    </span>
                  </span>
                  {canManage && !ownerIds.has(peer.accountId!) && (
                    <button
                      className="link"
                      disabled={busy}
                      onClick={() => void run(() => makeOwner(docId, peer.accountId!))}
                    >
                      Make owner
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section className="dialog-section">
            <h3>Time zone</h3>
            <p className="hint">Version history uses it to decide where one day ends.</p>
            {canManage ? (
              <TimeZonePicker
                value={info?.timeZone ?? 'UTC'}
                disabled={busy}
                onChange={(zone) => void run(() => changeTimeZone(docId, zone))}
              />
            ) : (
              <p>{info?.timeZone ?? '…'}</p>
            )}
          </section>
        </>
      )}
    </dialog>
  )
}
