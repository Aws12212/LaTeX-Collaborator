import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import {
  type Account,
  changeTimeZone,
  type DocInfo,
  fetchMembers,
  letInMember,
  makeOwner,
  type Member,
  removeMember,
  removeOwner,
  setLocked,
  unblockMember,
} from './account'
import { Icon } from './Icon'
import type { Peer, Session } from './session'
import { Switch } from './Switch'
import { TimeZonePicker } from './TimeZonePicker'

interface PeopleProps {
  docId: string
  account: Account
  info: DocInfo | null
  peers: Peer[]
  session: Session | null
  /** Fetches the owners and settings again after a change. */
  onChanged: () => Promise<void>
  onClose: () => void
}

type Tab = 'here' | 'everyone'

/** "Today, 14:05" or "3 Dec, 09:12", in the viewer's time zone. */
function formatSeen(ms: number): string {
  const date = new Date(ms)
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (date.toDateString() === new Date().toDateString()) return `today, ${time}`
  return `${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${time}`
}

/** The Share dialog: the link, owners, the people in the document, and its settings. */
export function People({ docId, account, info, peers, session, onChanged, onClose }: PeopleProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [tab, setTab] = useState<Tab>('here')
  const [members, setMembers] = useState<Member[] | null>(null)
  const [letInId, setLetInId] = useState('')

  useEffect(() => {
    dialogRef.current?.showModal()
  }, [])

  const canManage = info?.youAreOwner ?? false
  const ownerIds = new Set(info?.owners.map((owner) => owner.id))
  // Each account once, even if open in several tabs; you are listed first.
  const present = peers.filter(
    (peer, index) => peer.accountId && peers.findIndex((other) => other.accountId === peer.accountId) === index,
  )

  // Only owners may see everyone who joined.
  const loadMembers = useCallback(async () => {
    if (!canManage) return
    try {
      setMembers((await fetchMembers(docId)).members)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [docId, canManage])

  useEffect(() => {
    void loadMembers()
    return session?.onInfoChange(() => void loadMembers())
  }, [session, loadMembers])

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      await Promise.all([onChanged(), loadMembers()])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  function remove(accountId: string, name: string) {
    const sure = window.confirm(
      `Remove ${name} from this document?\n\nThey are disconnected now and cannot open it again until you let them back in. ` +
        'Their past edits stay. To stop them coming back with a new guest account, also lock the document.',
    )
    if (sure) void run(() => removeMember(docId, accountId))
  }

  function onLetIn(event: FormEvent) {
    event.preventDefault()
    void run(async () => {
      await letInMember(docId, letInId)
      setLetInId('')
    })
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

  const locked = info?.locked ?? false

  return (
    <dialog ref={dialogRef} className="dialog" onClose={onClose} aria-labelledby="share-title">
      <div className="dialog-head">
        <h2 id="share-title">Share</h2>
        <button className="button button-icon button-ghost" aria-label="Close" onClick={() => dialogRef.current?.close()}>
          <Icon name="close" />
        </button>
      </div>

      <section className="dialog-section">
        <p className="hint">
          {locked
            ? 'Locked: only members can open this document, even with the link.'
            : 'Anyone with this link can open and edit the document.'}
        </p>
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
            <p className="hint">Owners can change settings, manage saved versions, remove people and choose other owners.</p>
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
                      Remove as owner
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section className="dialog-section">
            <div className="tabs" role="tablist" aria-label="People">
              <button
                role="tab"
                aria-selected={tab === 'here'}
                className={`tab ${tab === 'here' ? 'tab-active' : ''}`}
                onClick={() => setTab('here')}
              >
                Here now <span className="tab-count">{present.length}</span>
              </button>
              {canManage && (
                <button
                  role="tab"
                  aria-selected={tab === 'everyone'}
                  className={`tab ${tab === 'everyone' ? 'tab-active' : ''}`}
                  onClick={() => setTab('everyone')}
                >
                  Everyone who joined{' '}
                  {members && <span className="tab-count">{members.filter((m) => !m.blocked).length}</span>}
                </button>
              )}
            </div>

            {tab === 'here' && (
              <ul className="list" role="tabpanel">
                {present.map((peer) => {
                  const isOwner = ownerIds.has(peer.accountId!)
                  return (
                    <li key={peer.clientId}>
                      <span className="list-main">
                        <span className="dot" style={{ backgroundColor: peer.color }} />
                        {peer.name}
                        {peer.isSelf && <span className="muted"> (you)</span>}
                        {isOwner && <span className="tag">owner</span>}
                      </span>
                      {canManage && !isOwner && !peer.isSelf && (
                        <span className="history-actions">
                          <button className="link" disabled={busy} onClick={() => void run(() => makeOwner(docId, peer.accountId!))}>
                            Make owner
                          </button>
                          <button className="link link-danger" disabled={busy} onClick={() => remove(peer.accountId!, peer.name)}>
                            Remove
                          </button>
                        </span>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}

            {tab === 'everyone' && canManage && (
              <div role="tabpanel">
                {!members ? (
                  <p className="muted">Loading…</p>
                ) : (
                  <ul className="list">
                    {members.map((member) => (
                      <li key={member.id} className={member.blocked ? 'member-removed' : undefined}>
                        <span className="list-main">
                          {member.displayName}
                          {member.id === account.id && <span className="muted"> (you)</span>}
                          {member.isOwner && <span className="tag">owner</span>}
                          {member.blocked && <span className="tag tag-danger">removed</span>}
                          <span className="history-meta">
                            {member.lastSeenAt ? `last here ${formatSeen(member.lastSeenAt)}` : 'let in, not here yet'}
                            {' · '}
                            <span title="Account ID">{member.id}</span>
                          </span>
                        </span>
                        {canManage && !member.isOwner && (
                          <span className="history-actions">
                            {member.blocked ? (
                              <button className="link" disabled={busy} onClick={() => void run(() => unblockMember(docId, member.id))}>
                                Let back in
                              </button>
                            ) : (
                              <button className="link link-danger" disabled={busy} onClick={() => remove(member.id, member.displayName)}>
                                Remove
                              </button>
                            )}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <form className="menu-form" onSubmit={onLetIn}>
                  <label className="field-label" htmlFor="let-in-id">
                    Let someone in by their account ID
                  </label>
                  <div className="input-row">
                    <input
                      id="let-in-id"
                      className="input"
                      placeholder="e.g. k3m9xq2wtp"
                      value={letInId}
                      onChange={(event) => setLetInId(event.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button className="button" disabled={busy || !letInId.trim()}>
                      Let in
                    </button>
                  </div>
                  <p className="hint">People who are locked out are shown their ID, to send you.</p>
                </form>
              </div>
            )}
          </section>

          <section className="dialog-section">
            <h3>Access</h3>
            {canManage ? (
              <>
                <Switch
                  checked={locked}
                  label="Lock this document"
                  onChange={(value) => void run(() => setLocked(docId, value))}
                />
                <p className="hint">
                  When locked, only people who have joined before (or whom you let in) can open it. Newcomers with
                  the link are turned away.
                </p>
              </>
            ) : (
              <p className="hint">
                {locked ? 'Locked: only members can open it.' : 'Open to anyone with the link.'} Only owners can change
                this.
              </p>
            )}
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
