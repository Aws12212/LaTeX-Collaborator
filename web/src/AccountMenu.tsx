import { type FormEvent, useEffect, useRef, useState } from 'react'
import {
  type Account,
  fetchRecoveryCode,
  forgotPassword,
  logIn,
  registerEmail,
  resendVerification,
  signInWithCode,
  signOut,
} from './account'
import { Icon } from './Icon'

interface AccountMenuProps {
  account: Account
  /** The name being edited; saved to the account after a pause. */
  name: string
  onNameChange: (name: string) => void
  onNameBlur: () => void
  color: string
  /** Called when the account changes (e.g. an email was added). */
  onAccountChange: (account: Account) => void
}

type GuestView = 'menu' | 'register' | 'login' | 'forgot' | 'code'

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The account button at the right of the top bar, and its menu.
 *
 * A guest can create a full account (email and password), log in to one, or
 * use a sign-in code. An email account shows its address and can sign out.
 */
export function AccountMenu({ account, name, onNameChange, onNameBlur, color, onAccountChange }: AccountMenuProps) {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<GuestView>('menu')
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [codeInput, setCodeInput] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const shownName = name.trim() || account.displayName

  // Close when clicking anywhere else or pressing Escape.
  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  function go(next: GuestView) {
    setView(next)
    setError(null)
    setNotice(null)
    setPassword('')
  }

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  const onRegister = (event: FormEvent) => {
    event.preventDefault()
    void run(async () => {
      const result = await registerEmail(email, password)
      onAccountChange(result.account)
      go('menu')
      setNotice(
        result.emailSent
          ? `Account created. We sent a confirmation link to ${result.account.email}.`
          : 'Account created, but the confirmation email could not be sent. Try again later from this menu.',
      )
    })
  }

  const onLogin = (event: FormEvent) => {
    event.preventDefault()
    void run(async () => {
      await logIn(email, password)
      location.reload() // start again as that account
    })
  }

  const onForgot = (event: FormEvent) => {
    event.preventDefault()
    void run(async () => {
      await forgotPassword(email)
      go('login')
      setNotice(`If ${email.trim()} has an account, a link to reset its password is on its way.`)
    })
  }

  const onCodeSignIn = (event: FormEvent) => {
    event.preventDefault()
    void run(async () => {
      await signInWithCode(codeInput)
      location.reload()
    })
  }

  async function copyCode() {
    if (!code) return
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard blocked: the code is selectable on screen instead.
    }
  }

  function onSignOut() {
    const sure = account.hasEmail
      ? window.confirm('Sign out of this browser? You can log back in with your email and password.')
      : window.confirm(
          'Sign out of this browser?\n\nThis is a guest account: to get back into it you need its sign-in code, ' +
            'so copy it first. A new guest account starts here after signing out.',
        )
    if (!sure) return
    void run(async () => {
      await signOut()
      location.reload()
    })
  }

  const emailForm = (submitLabel: string, onSubmit: (event: FormEvent) => void, withPassword = true) => (
    <form className="menu-form" onSubmit={onSubmit}>
      <label className="field-label" htmlFor="account-email">
        Email
      </label>
      <input
        id="account-email"
        className="input"
        type="email"
        autoComplete="email"
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        required
      />
      {withPassword && (
        <>
          <label className="field-label" htmlFor="account-password">
            Password
          </label>
          <input
            id="account-password"
            className="input"
            type="password"
            autoComplete={submitLabel === 'Create account' ? 'new-password' : 'current-password'}
            minLength={submitLabel === 'Create account' ? 8 : undefined}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </>
      )}
      <button className="button button-primary menu-submit" disabled={busy}>
        {busy ? 'Please wait…' : submitLabel}
      </button>
    </form>
  )

  return (
    <div className="account" ref={rootRef}>
      <button
        className="account-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Your account: ${shownName}`}
        title="Your account"
        onClick={() => {
          setOpen((value) => !value)
          go('menu')
        }}
      >
        <span className="avatar avatar-small" style={{ backgroundColor: color }} aria-hidden="true">
          {shownName.charAt(0).toUpperCase() || '?'}
        </span>
        <span className="account-name">{shownName}</span>
        <Icon name="chevronDown" size={14} />
      </button>

      {open && (
        <div className="menu" role="dialog" aria-label="Your account">
          {view === 'menu' && (
            <>
              <div className="menu-section">
                <label className="field-label" htmlFor="account-name">
                  Your name
                </label>
                <input
                  id="account-name"
                  className="input"
                  value={name}
                  maxLength={32}
                  onChange={(event) => onNameChange(event.target.value)}
                  onBlur={onNameBlur}
                />
                <p className="hint">Shown to people in your documents.</p>
              </div>

              {account.hasEmail ? (
                <div className="menu-section">
                  <p className="menu-heading">Signed in as</p>
                  <p className="menu-email">
                    {account.email}{' '}
                    {account.emailVerified ? (
                      <span className="badge badge-ok">confirmed</span>
                    ) : (
                      <span className="badge badge-warn">not confirmed</span>
                    )}
                  </p>
                  {!account.emailVerified && (
                    <p className="hint">
                      Check your inbox for the confirmation link.{' '}
                      <button
                        className="link"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await resendVerification()
                            setNotice('A new confirmation link is on its way.')
                          })
                        }
                      >
                        Send it again
                      </button>
                    </p>
                  )}
                </div>
              ) : (
                <div className="menu-section">
                  <p className="menu-heading">You are using a guest account</p>
                  <p className="hint">
                    Add an email and password to keep it and use it on any device. Your documents stay
                    yours.
                  </p>
                  <div className="menu-actions">
                    <button className="button button-primary" onClick={() => go('register')}>
                      Create account
                    </button>
                    <button className="button" onClick={() => go('login')}>
                      Log in
                    </button>
                  </div>
                  <button className="link menu-more" onClick={() => go('code')}>
                    Use a sign-in code instead
                  </button>
                </div>
              )}
            </>
          )}

          {view === 'register' && (
            <div className="menu-section">
              <button className="link menu-back" onClick={() => go('menu')}>
                ← Back
              </button>
              <p className="menu-heading">Create an account</p>
              <p className="hint">This guest account becomes yours, with everything in it.</p>
              {emailForm('Create account', onRegister)}
              <p className="hint">At least 8 characters.</p>
            </div>
          )}

          {view === 'login' && (
            <div className="menu-section">
              <button className="link menu-back" onClick={() => go('menu')}>
                ← Back
              </button>
              <p className="menu-heading">Log in</p>
              <p className="hint">
                This browser switches to that account. To keep this guest account&apos;s documents, create an
                account instead.
              </p>
              {emailForm('Log in', onLogin)}
              <button className="link menu-more" onClick={() => go('forgot')}>
                Forgot your password?
              </button>
            </div>
          )}

          {view === 'forgot' && (
            <div className="menu-section">
              <button className="link menu-back" onClick={() => go('login')}>
                ← Back
              </button>
              <p className="menu-heading">Reset your password</p>
              <p className="hint">We will email you a link to choose a new one.</p>
              {emailForm('Send reset link', onForgot, false)}
            </div>
          )}

          {view === 'code' && (
            <div className="menu-section">
              <button className="link menu-back" onClick={() => go('menu')}>
                ← Back
              </button>
              <p className="menu-heading">
                <Icon name="key" size={14} /> Sign-in codes
              </p>
              <p className="hint">
                Without an email, this code is the only key to your guest account. Keep it safe and never
                share it.
              </p>
              {code ? (
                <div className="code-row">
                  <code className="code">{code}</code>
                  <button
                    className="button button-icon"
                    onClick={() => void copyCode()}
                    aria-label="Copy sign-in code"
                    title="Copy"
                  >
                    <Icon name={copied ? 'check' : 'copy'} />
                  </button>
                </div>
              ) : (
                <button
                  className="button"
                  onClick={() => void run(async () => setCode(await fetchRecoveryCode()))}
                >
                  Show my sign-in code
                </button>
              )}
              <form className="menu-form" onSubmit={onCodeSignIn}>
                <label className="field-label" htmlFor="signin-code">
                  Sign in with a code
                </label>
                <div className="input-row">
                  <input
                    id="signin-code"
                    className="input"
                    placeholder="Paste a sign-in code"
                    value={codeInput}
                    onChange={(event) => setCodeInput(event.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button className="button button-primary" disabled={busy || !codeInput.trim()}>
                    Sign in
                  </button>
                </div>
              </form>
            </div>
          )}

          {notice && !error && (
            <p className="alert alert-ok" role="status">
              {notice}
            </p>
          )}
          {error && (
            <p className="alert alert-error" role="alert">
              {error}
            </p>
          )}

          {view === 'menu' && (
            <div className="menu-footer">
              <button className="button button-ghost button-danger" disabled={busy} onClick={onSignOut}>
                <Icon name="signOut" /> Sign out
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
