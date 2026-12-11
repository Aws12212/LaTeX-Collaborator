import { type FormEvent, useEffect, useState } from 'react'
import { resetPassword, verifyEmail } from './account'

// The pages that links in emails open: /verify?token=… and /reset?token=…,
// and the centred card they (and the "no access" page) are drawn in.

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="standalone">
      <div className="standalone-card">
        <a className="brand" href="/">
          <span className="logo-mark" aria-hidden="true">
            ct
          </span>
          <span className="brand-name">collab-tex</span>
        </a>
        <h1 className="standalone-title">{title}</h1>
        {children}
      </div>
    </main>
  )
}

// A token works once. React (in development) runs effects twice, so the
// request is remembered and shared rather than sent again.
const verifying = new Map<string, Promise<void>>()

export function VerifyPage({ token }: { token: string }) {
  const [state, setState] = useState<'working' | 'done' | string>('working')

  useEffect(() => {
    let cancelled = false
    if (!verifying.has(token)) verifying.set(token, verifyEmail(token))
    verifying
      .get(token)!
      .then(() => !cancelled && setState('done'))
      .catch((err) => !cancelled && setState(message(err)))
    return () => {
      cancelled = true
    }
  }, [token])

  if (state === 'working') return <Card title="Confirming your email…">{null}</Card>
  if (state === 'done') {
    return (
      <Card title="Email confirmed">
        <p className="hint">Thanks! Your account is all set.</p>
        <a className="button button-primary" href="/">
          Start a document
        </a>
      </Card>
    )
  }
  return (
    <Card title="This link did not work">
      <p className="alert alert-error">{state}</p>
      <p className="hint">You can ask for a new link from the account menu.</p>
    </Card>
  )
}

export function ResetPage({ token }: { token: string }) {
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (password !== again) {
      setError('The two passwords are different')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await resetPassword(token, password)
      setDone(true)
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  if (done) {
    return (
      <Card title="Password changed">
        <p className="hint">You are signed in on this browser, and signed out everywhere else.</p>
        <a className="button button-primary" href="/">
          Start a document
        </a>
      </Card>
    )
  }
  return (
    <Card title="Choose a new password">
      <form className="menu-form" onSubmit={(event) => void onSubmit(event)}>
        <label className="field-label" htmlFor="new-password">
          New password
        </label>
        <input
          id="new-password"
          className="input"
          type="password"
          autoComplete="new-password"
          minLength={8}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />
        <label className="field-label" htmlFor="new-password-again">
          The same again
        </label>
        <input
          id="new-password-again"
          className="input"
          type="password"
          autoComplete="new-password"
          value={again}
          onChange={(event) => setAgain(event.target.value)}
          required
        />
        <p className="hint">At least 8 characters.</p>
        {error && (
          <p className="alert alert-error" role="alert">
            {error}
          </p>
        )}
        <button className="button button-primary menu-submit" disabled={busy}>
          {busy ? 'Please wait…' : 'Change password'}
        </button>
      </form>
    </Card>
  )
}
