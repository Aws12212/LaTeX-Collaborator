import { useCallback, useEffect, useState } from 'react'
import { type DocInfo, fetchDocInfo } from './account'
import type { Session } from './session'

/**
 * The document's owners and settings, kept up to date: fetched when the page
 * opens, when the connection comes back, and whenever the server signals a
 * change through the shared document.
 */
export function useDocInfo(
  docId: string,
  session: Session | null,
  online: boolean,
): { info: DocInfo | null; refresh: () => Promise<void> } {
  const [info, setInfo] = useState<DocInfo | null>(null)

  const refresh = useCallback(async () => {
    try {
      setInfo(await fetchDocInfo(docId))
    } catch (err) {
      console.error('Could not load the document details:', err)
    }
  }, [docId])

  useEffect(() => {
    if (online) void refresh()
  }, [online, refresh])

  useEffect(() => {
    if (!session) return
    return session.onInfoChange(() => void refresh())
  }, [session, refresh])

  return { info, refresh }
}
