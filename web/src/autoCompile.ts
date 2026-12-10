// Auto-compile, switched per person.
//
// Compiling happens on the server, once per document for everyone, so one
// person turning auto-compile off must not stop it for the others. Instead it
// pauses *their* preview: it stays on the PDF they last saw until they ask for
// the newer one. The server keeps compiling in the background, so by the time
// they click "Update preview" the new PDF is usually ready already.
import { useEffect, useState } from 'react'
import type { CompileInfo } from './compileStatus'

const STORAGE_KEY = 'collab-tex:autoCompile'

function load(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'off'
  } catch {
    return true
  }
}

export interface AutoCompile {
  enabled: boolean
  setEnabled: (enabled: boolean) => void
  /** What the preview shows: the latest compile, or the paused one. */
  shown: CompileInfo
  /** Paused and the server has something newer than what is shown. */
  updateAvailable: boolean
  /** Waiting for a compile in progress, to show it when it finishes. */
  waiting: boolean
  /** Shows the newest result, or the one being compiled once it is done. */
  updateNow: () => void
}

export function useAutoCompile(latest: CompileInfo): AutoCompile {
  const [enabled, setEnabledState] = useState(load)
  const [shown, setShown] = useState(latest)
  const [waiting, setWaiting] = useState(false)

  const finished = latest.status.state === 'ok' || latest.status.state === 'error'

  useEffect(() => {
    if (enabled) {
      setShown(latest)
    } else if (waiting && finished) {
      setShown(latest)
      setWaiting(false)
    }
  }, [enabled, latest, waiting, finished])

  function setEnabled(value: boolean) {
    setEnabledState(value)
    setWaiting(false)
    try {
      localStorage.setItem(STORAGE_KEY, value ? 'on' : 'off')
    } catch {
      // Storage unavailable (private window): the choice lasts for this visit.
    }
  }

  return {
    enabled,
    setEnabled,
    shown,
    updateAvailable: !enabled && latest.status !== shown.status,
    waiting,
    updateNow() {
      if (finished) setShown(latest)
      else setWaiting(true)
    },
  }
}
