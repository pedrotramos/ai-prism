import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getJSON, patchJSON } from '../../api.ts'
import { applySessionModes } from '../../lib/ucSkills.ts'
import type { UcMode, UcSkillEntry } from '../../lib/ucSkills.ts'

// The released Unity Catalog skills of the open chat (SK2): the list the server returns for THIS user (access state from their own
// token), with the chat's override applied. A chat that does not exist yet keeps its picks locally (`pending`); they travel with the
// first message. An open chat saves them with PATCH /api/sessions/:id { skillModes }.
export interface UcSkillsState {
  /** every released skill with the chat's override applied */
  list: UcSkillEntry[]
  /** the chat's override map ({ "<release id>": mode }); sent with the first message of a new chat */
  modes: Record<string, UcMode>
  /** true once the list is loaded and at least one skill is released */
  any: boolean
  /** `null` clears the override (the user's default applies) */
  setMode: (id: number, mode: UcMode | null) => Promise<boolean>
}

export function useUcSkills(sessionId: string | number | null | undefined): UcSkillsState {
  const [base, setBase] = useState<UcSkillEntry[]>([])
  const [modes, setModes] = useState<Record<string, UcMode>>({})
  const seq = useRef(0)
  const sid = sessionId == null ? null : String(sessionId)

  useEffect(() => {
    const mine = ++seq.current
    getJSON<{ uc?: UcSkillEntry[] }>(`/api/skills${sid ? `?sessionId=${encodeURIComponent(sid)}` : ''}`).then(
      (r) => {
        if (mine !== seq.current) return
        const uc = r.uc || []
        setBase(uc)
        setModes(Object.fromEntries(uc.filter((s) => s.sessionMode).map((s) => [String(s.id), s.sessionMode as UcMode])))
      },
      () => {
        if (mine === seq.current) setBase([])
      }
    )
  }, [sid])

  const list = useMemo(() => applySessionModes(base, modes), [base, modes])

  const setMode = useCallback(
    async (id: number, mode: UcMode | null): Promise<boolean> => {
      const prev = modes
      const next = { ...modes }
      if (mode) next[String(id)] = mode
      else delete next[String(id)]
      setModes(next)
      if (!sid) return true // a chat that does not exist yet: it travels with the first message
      try {
        await patchJSON(`/api/sessions/${encodeURIComponent(sid)}`, { skillModes: next })
        return true
      } catch {
        setModes(prev)
        return false
      }
    },
    [modes, sid]
  )

  return { list, modes, any: base.length > 0, setMode }
}
