import { useState } from 'react'
import { Card } from './EmailLinkPage'
import { Icon } from './Icon'

interface NoAccessPageProps {
  reason: 'removed' | 'locked'
  /** Your account ID, which an owner needs to let you in. */
  accountId: string
}

/** Shown instead of the editor when you may not open a document. */
export function NoAccessPage({ reason, accountId }: NoAccessPageProps) {
  const [copied, setCopied] = useState(false)

  async function copyId() {
    try {
      await navigator.clipboard.writeText(accountId)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard blocked: the ID is selectable on screen instead.
    }
  }

  return (
    <Card title={reason === 'removed' ? 'You were removed from this document' : 'This document is locked'}>
      <p className="hint">
        {reason === 'removed'
          ? 'An owner removed you, so you can no longer open or edit it.'
          : 'Only its members can open it.'}{' '}
        To be let in, send an owner your account ID:
      </p>
      <div className="code-row">
        <code className="code">{accountId}</code>
        <button className="button button-icon" onClick={() => void copyId()} aria-label="Copy your account ID" title="Copy">
          <Icon name={copied ? 'check' : 'copy'} />
        </button>
      </div>
      <div className="menu-actions">
        <button className="button" onClick={() => location.reload()}>
          Try again
        </button>
        <a className="button button-primary" href="/">
          Start a new document
        </a>
      </div>
    </Card>
  )
}
