import { useCallback, useState } from 'react'
import { shareLink } from './shareLogic.ts'

/** Copies a share's link (built from this page) and says so for a moment; `copied` is the token just copied. */
export function useCopyLink() {
  const [copied, setCopied] = useState<string | null>(null)
  const copy = useCallback(async (token: string) => {
    const url = shareLink({ origin: location.origin, pathname: location.pathname }, token)
    try {
      await navigator.clipboard.writeText(url)
    } catch {
      // no clipboard permission: a prompt keeps the link reachable, never a silent failure
      window.prompt('', url)
    }
    setCopied(token)
    window.setTimeout(() => setCopied((c) => (c === token ? null : c)), 2500)
  }, [])
  return { copied, copy }
}
