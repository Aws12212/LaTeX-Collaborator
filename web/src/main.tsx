import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { browserTimeZone, createDocument, ensureAccount, fetchDocInfo } from './account'
import { App } from './App'
import { ResetPage, VerifyPage } from './EmailLinkPage'
import { NoAccessPage } from './NoAccessPage'
import { legacyName } from './identity'
import './styles.css'

// A document lives at /d/<id>. Anyone with the link can edit it.
const DOC_PATH = /^\/d\/([A-Za-z0-9_-]{1,64})$/

const root = document.getElementById('root')!

/** The pages opened by links in emails; true if this is one of them. */
function startEmailLinkPage(): boolean {
  const page = location.pathname === '/verify' ? 'verify' : location.pathname === '/reset' ? 'reset' : null
  const token = new URLSearchParams(location.search).get('token')
  if (!page || !token) return false
  // Take the token out of the address bar, so it is not kept in history or
  // shared by accident.
  history.replaceState(null, '', location.pathname)
  createRoot(root).render(
    <StrictMode>{page === 'verify' ? <VerifyPage token={token} /> : <ResetPage token={token} />}</StrictMode>,
  )
  return true
}

async function start() {
  if (startEmailLinkPage()) return
  const account = await ensureAccount(legacyName())
  const match = DOC_PATH.exec(location.pathname)
  if (!match) {
    // The server creates the document, so it can record you as its owner.
    const id = await createDocument(browserTimeZone())
    location.replace(`/d/${id}`)
    return
  }
  // Removed, or locked out: say so instead of opening an editor that cannot connect.
  const { access } = await fetchDocInfo(match[1])
  if (access !== 'open') {
    createRoot(root).render(
      <StrictMode>
        <NoAccessPage reason={access} accountId={account.id} />
      </StrictMode>,
    )
    return
  }
  createRoot(root).render(
    <StrictMode>
      <App docId={match[1]} initialAccount={account} />
    </StrictMode>,
  )
}

start().catch((err) => {
  console.error(err)
  root.textContent = `collab-tex could not start: ${err instanceof Error ? err.message : String(err)}`
  root.className = 'startup-error'
})
