import { useCallback, useEffect, useState } from 'react'
import { MAIN_FILE } from '../../shared/project.ts'
import { type Account, renameAccount } from './account'
import { AccountMenu } from './AccountMenu'
import { useAutoCompile } from './autoCompile'
import { type CompileStatus, useCompileStatus } from './compileStatus'
import { useDocInfo } from './docInfo'
import { Editor, type Jump } from './Editor'
import { Files } from './Files'
import { History } from './History'
import { Icon } from './Icon'
import { loadColor } from './identity'
import { Logo } from './Logo'
import { NoAccessPage } from './NoAccessPage'
import { People } from './People'
import { useProblems, useSpellingSetting } from './problems'
import { ProblemsPanel } from './ProblemsPanel'
import { Preview } from './Preview'
import {
  type AccessLost,
  type ConnectionState,
  openSession,
  type Peer,
  type ProjectFile,
  type Session,
} from './session'
import { Switch } from './Switch'

function useSession(docId: string): Session | null {
  const [session, setSession] = useState<Session | null>(null)
  useEffect(() => {
    const opened = openSession(docId)
    setSession(opened)
    return () => {
      opened.destroy()
      setSession(null)
    }
  }, [docId])
  return session
}

function useConnection(session: Session | null): ConnectionState {
  const [state, setState] = useState<ConnectionState>('connecting')
  useEffect(() => {
    if (!session) return
    // Read the current state as well as listening for changes: the socket may
    // already have connected before this effect ran (it does when the page is
    // slow to render, e.g. in a background tab), and that event is then gone.
    setState(session.provider.wsconnected ? 'connected' : 'connecting')
    const onStatus = (event: { status: ConnectionState }) => setState(event.status)
    session.provider.on('status', onStatus)
    return () => session.provider.off('status', onStatus)
  }, [session])
  return state
}

function usePeers(session: Session | null): Peer[] {
  const [peers, setPeers] = useState<Peer[]>([])
  useEffect(() => {
    if (!session) return
    const update = () => setPeers(session.peers())
    update()
    session.provider.awareness.on('change', update)
    return () => session.provider.awareness.off('change', update)
  }, [session])
  return peers
}

function useFiles(session: Session | null): ProjectFile[] {
  const [files, setFiles] = useState<ProjectFile[]>([])
  useEffect(() => {
    if (!session) return
    const update = () => setFiles(session.listFiles())
    update()
    return session.onFilesChange(update)
  }, [session])
  return files
}

/** The document's name: the \title{...} in main.tex, kept up to date as people type. */
function useDocTitle(session: Session | null, files: ProjectFile[]): string {
  const [title, setTitle] = useState('')
  const main = files.length > 0 ? (session?.getText(MAIN_FILE) ?? null) : null
  useEffect(() => {
    if (!main) return
    const read = () => {
      const match = /\\title(?:\[[^\]]*\])?\{([^{}\n]*)\}/.exec(main.toString())
      setTitle(match ? match[1].replace(/\\\\|~/g, ' ').trim() : '')
    }
    read()
    main.observe(read)
    return () => main.unobserve(read)
  }, [main])
  return title
}

const CONNECTION_LABEL: Record<ConnectionState, string> = {
  connecting: 'Connecting…',
  connected: 'Connected',
  disconnected: 'Offline: your edits will sync when you reconnect',
}

function compileLabel(status: CompileStatus): string {
  switch (status.state) {
    case 'compiling':
      return 'Compiling…'
    case 'ok':
      return `Compiled in ${(status.durationMs / 1000).toFixed(1)} s`
    case 'error':
      return status.errors.length === 1 ? '1 error' : `${status.errors.length} errors`
    case 'unavailable':
      return 'No preview'
    case 'idle':
      return 'Waiting'
  }
}

/** Saves display-name edits to the account once typing pauses. */
function useAccountName(initial: Account) {
  const [account, setAccount] = useState(initial)
  const [name, setName] = useState(initial.displayName)

  useEffect(() => {
    const wanted = name.trim()
    if (!wanted || wanted === account.displayName) return
    const timer = window.setTimeout(() => {
      renameAccount(wanted)
        .then(setAccount)
        .catch((err) => console.error('Could not save your name:', err))
    }, 600)
    return () => window.clearTimeout(timer)
  }, [name, account.displayName])

  return { account, setAccount, name, setName, resetName: () => setName(account.displayName) }
}

/** Other people here, as overlapping initials; at most four, then "+N". */
function Collaborators({ peers }: { peers: Peer[] }) {
  const others = peers.filter((peer) => !peer.isSelf)
  if (others.length === 0) return null
  const shown = others.slice(0, 4)
  return (
    <ul className="avatar-stack" aria-label={`${others.length} other ${others.length === 1 ? 'person' : 'people'} here`}>
      {shown.map((peer) => (
        <li key={peer.clientId} className="avatar" style={{ backgroundColor: peer.color }} title={peer.name}>
          {peer.name.trim().charAt(0).toUpperCase() || '?'}
        </li>
      ))}
      {others.length > shown.length && (
        <li className="avatar avatar-more" title={others.slice(4).map((peer) => peer.name).join(', ')}>
          +{others.length - shown.length}
        </li>
      )}
    </ul>
  )
}

export function App({ docId, initialAccount }: { docId: string; initialAccount: Account }) {
  const { account, setAccount, name, setName, resetName } = useAccountName(initialAccount)
  const [color] = useState(loadColor)
  const session = useSession(docId)
  const connection = useConnection(session)
  const peers = usePeers(session)
  const files = useFiles(session)
  const title = useDocTitle(session, files)
  const compile = useCompileStatus(docId, connection === 'connected')
  const autoCompile = useAutoCompile(compile)
  const { info, refresh: refreshInfo } = useDocInfo(docId, session, connection === 'connected')
  const [activePath, setActivePath] = useState(MAIN_FILE)
  const [jump, setJump] = useState<Jump | null>(null)
  const [showShare, setShowShare] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [accessLost, setAccessLost] = useState<AccessLost | null>(null)
  const [spelling, setSpelling] = useSpellingSetting()
  // Bumped when a word is added to your dictionary, so the list rechecks.
  const [dictionaryVersion, setDictionaryVersion] = useState(0)
  const problems = useProblems(session, spelling, dictionaryVersion)

  // An owner removed you (or locked you out) while you had it open.
  useEffect(() => session?.onAccessLost(setAccessLost), [session])

  useEffect(() => {
    session?.setUser({ accountId: account.id, name: name.trim() || account.displayName, color })
  }, [session, account, name, color])

  useEffect(() => {
    document.title = title ? `${title} · TeXjam` : 'TeXjam'
  }, [title])

  // If someone deletes the file you have open, fall back to main.tex.
  useEffect(() => {
    if (files.length > 0 && !files.some((file) => file.path === activePath)) {
      setActivePath(MAIN_FILE)
    }
  }, [files, activePath])

  const onJump = useCallback(
    (file: string, line: number) => {
      // Errors in files outside the project (a package, say) open main.tex.
      const path = session?.getText(file) ? file : MAIN_FILE
      setActivePath(path)
      setJump({ path, line: path === file ? line : 1, id: Date.now() })
    },
    [session],
  )

  // `files` is in scope so this re-reads when a file is created or replaced.
  const activeText = files.length > 0 ? (session?.getText(activePath) ?? null) : null
  const pdfFileName = `${(title || 'document').replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'document'}.pdf`

  if (accessLost) return <NoAccessPage reason={accessLost} accountId={account.id} />

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-left">
          <a className="brand" href="/" title="Start a new document">
            <Logo />
            <span className="brand-name">TeXjam</span>
          </a>
          <span className="topbar-divider" aria-hidden="true" />
          <h1 className="doc-title" title={title || 'Untitled document'}>
            {title || 'Untitled document'}
          </h1>
          <span className={`connection connection-${connection}`} title={CONNECTION_LABEL[connection]}>
            <span className="dot" aria-hidden="true" />
            <span className="connection-label">{CONNECTION_LABEL[connection]}</span>
          </span>
        </div>

        <div className="topbar-right">
          <Collaborators peers={peers} />
          <button
            className="button button-ghost"
            disabled={!session}
            onClick={() => setShowHistory(true)}
            aria-label="Version history"
            title="Version history"
          >
            <Icon name="history" /> <span className="label-wide">History</span>
          </button>
          <button className="button button-primary" onClick={() => setShowShare(true)}>
            <Icon name="share" /> Share
          </button>
          <AccountMenu
            account={account}
            name={name}
            onNameChange={setName}
            onNameBlur={() => {
              if (!name.trim()) resetName()
            }}
            color={color}
            onAccountChange={setAccount}
          />
        </div>
      </header>

      <main className="panes">
        <section className="pane pane-files">
          {session && <Files session={session} files={files} activePath={activePath} onOpen={setActivePath} />}
        </section>

        <section className="pane pane-editor" aria-label={`Source of ${activePath}`}>
          <div className="pane-header">
            <span className="pane-title pane-title-file">
              <Icon name="file" size={14} />
              {activePath}
            </span>
            {activePath === MAIN_FILE && <span className="tag">compiled</span>}
          </div>
          <div className="pane-body">
            {session && activeText ? (
              <Editor
                session={session}
                path={activePath}
                text={activeText}
                jump={jump}
                spelling={spelling}
                onWordAdded={() => setDictionaryVersion((v) => v + 1)}
              />
            ) : (
              <p className="pane-empty">Loading…</p>
            )}
          </div>
          <ProblemsPanel problems={problems} onJump={onJump} spelling={spelling} onSpellingChange={setSpelling} />
        </section>

        <section className="pane pane-preview" aria-label="Preview">
          <div className="pane-header">
            <span className="pane-title label-wide">Preview</span>
            {autoCompile.enabled ? (
              <span className={`status status-${compile.status.state}`}>{compileLabel(compile.status)}</span>
            ) : (
              <span className={`status ${autoCompile.updateAvailable ? 'status-pending' : ''}`}>
                {autoCompile.waiting ? 'Compiling…' : autoCompile.updateAvailable ? 'Newer version ready' : 'Up to date'}
              </span>
            )}
            <div className="toolbar toolbar-end">
              <Switch
                label="Auto-compile"
                title="Off: your preview stays put until you update it. Other people are not affected."
                checked={autoCompile.enabled}
                onChange={autoCompile.setEnabled}
              />
              {autoCompile.enabled ? (
                <button
                  className="button button-small"
                  disabled={compile.status.state === 'unavailable' || compile.status.state === 'compiling'}
                  onClick={() => void fetch(`/api/docs/${docId}/compile`, { method: 'POST' })}
                  aria-label="Recompile"
                  title="Recompile now"
                >
                  <Icon name="refresh" size={14} /> <span className="label-wide">Recompile</span>
                </button>
              ) : (
                <button
                  className={`button button-small ${autoCompile.updateAvailable ? 'button-primary' : ''}`}
                  disabled={!autoCompile.updateAvailable || autoCompile.waiting}
                  onClick={autoCompile.updateNow}
                  aria-label="Update preview"
                  title="Show the newest version"
                >
                  <Icon name="refresh" size={14} /> <span className="label-wide">Update</span>
                </button>
              )}
              <a
                className={`button button-small button-icon ${autoCompile.shown.pdfVersion ? '' : 'is-disabled'}`}
                href={autoCompile.shown.pdfVersion ? `/api/docs/${docId}/pdf?v=${autoCompile.shown.pdfVersion}` : undefined}
                download={pdfFileName}
                aria-label="Download PDF"
                aria-disabled={!autoCompile.shown.pdfVersion}
                title="Download PDF"
              >
                <Icon name="download" size={14} />
              </a>
            </div>
          </div>
          <div className="pane-body">
            <Preview docId={docId} compile={autoCompile.shown} onJump={onJump} />
          </div>
        </section>
      </main>

      {showShare && (
        <People
          docId={docId}
          account={account}
          info={info}
          peers={peers}
          session={session}
          onChanged={refreshInfo}
          onClose={() => setShowShare(false)}
        />
      )}
      {showHistory && session && <History docId={docId} session={session} onClose={() => setShowHistory(false)} />}
    </div>
  )
}
