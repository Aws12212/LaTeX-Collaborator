import { useEffect, useMemo, useRef, useState } from 'react'
import {
  type Account,
  changeTimeZone,
  type DocInfo,
  fetchRecoveryCode,
  makeOwner,
  removeOwner,
  signInWithCode,
} from './account'
import type { Peer } from './session'

interface PeopleProps {
  docId: string
  account: Account
  info: DocInfo | null
  peers: Peer[]
  /** Fetches the owners and settings again after a change. */
  onChanged: () => Promise<void>
  onClose: () => void
}

function timeZones(): string[] {
  try {
    return Intl.supportedValuesOf('timeZone')
  } catch {
    return ['UTC']
  }
}

/** The People dialog: owners, who is here, document settings and your account. */
export function People({ docId, account, info, peers, onChanged, onClose }: PeopleProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null)
  const [codeInput, setCodeInput] = useState('')
  const zones = useMemo(timeZones, [])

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

  async function signIn() {
    setBusy(true)
    setError(null)
    try {
      await signInWithCode(codeInput)
      location.reload() // start again as the other account
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <dialog ref={dialogRef} className="people" onClose={onClose} aria-labelledby="people-title">
      <div className="people-head">
        <h2 id="people-title">People and settings</h2>
        <button className="button" onClick={() => dialogRef.current?.close()}>
          Close
        </button>
      </div>

      {error && (
        <p className="people-error" role="alert">
          {error}
        </p>
      )}

      {info && !info.hasOwners ? (
        <p className="muted">
          This document was made before documents had owners, so everyone with the link can do
          everything. Create a new document to have owners.
        </p>
      ) : (
        <>
          <section>
            <h3>Owners</h3>
            <p className="muted">Owners can change settings and choose other owners.</p>
            <ul className="people-list">
              {info?.owners.map((owner) => (
                <li key={owner.id}>
                  <span>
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

          <section>
            <h3>Here now</h3>
            <ul className="people-list">
              {present.map((peer) => (
                <li key={peer.clientId}>
                  <span>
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

          <section>
            <h3>Time zone</h3>
            <p className="muted">Version history uses it to decide where one day ends.</p>
            {canManage ? (
              <select
                className="select"
                aria-label="Document time zone"
                value={info?.timeZone ?? 'UTC'}
                disabled={busy}
                onChange={(event) => void run(() => changeTimeZone(docId, event.target.value))}
              >
                {zones.map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            ) : (
              <p>{info?.timeZone ?? '…'}</p>
            )}
          </section>
        </>
      )}

      <section>
        <h3>Your account</h3>
        <p className="muted">
          Your account lives in this browser. To use it on another device, or after clearing your
          browser, keep your recovery code somewhere safe. Anyone with it can act as you.
        </p>
        {recoveryCode ? (
          <p className="code">{recoveryCode}</p>
        ) : (
          <button
            className="button"
            disabled={busy}
            onClick={() =>
              void fetchRecoveryCode()
                .then(setRecoveryCode)
                .catch((err) => setError(String(err)))
            }
          >
            Show my recovery code
          </button>
        )}
        <form
          className="signin"
          onSubmit={(event) => {
            event.preventDefault()
            if (codeInput.trim()) void signIn()
          }}
        >
          <label htmlFor="recovery-input">Use a recovery code from another device</label>
          <div className="signin-row">
            <input
              id="recovery-input"
              className="name"
              value={codeInput}
              onChange={(event) => setCodeInput(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
            <button className="button" disabled={busy || !codeInput.trim()}>
              Sign in
            </button>
          </div>
        </form>
      </section>
    </dialog>
  )
}
