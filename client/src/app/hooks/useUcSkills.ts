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

interface Loaded {
  /** the chat the list was loaded for (null: a chat that does not exist yet) */
  sid: string | null
  base: UcSkillEntry[]
  modes: Record<string, UcMode>
}
const NOT_LOADED: Loaded = { sid: null, base: [], modes: {} }

export function useUcSkills(sessionId: string | number | null | undefined): UcSkillsState {
  const sid = sessionId == null ? null : String(sessionId)
  // one state object that remembers WHICH chat it belongs to: a list or an override map loaded for another chat is "not loaded for
  // this chat" and reads as no UC skills and no modes, never the previous chat's (a switch must not leak them into the "/" menu or
  // into the first message of the new chat)
  const [state, setState] = useState<{ sid: string | null; loaded: boolean; base: UcSkillEntry[]; modes: Record<string, UcMode> }>({ ...NOT_LOADED, loaded: false })
  const seq = useRef(0)
  const current = state.loaded && state.sid === sid ? state : { ...NOT_LOADED, loaded: false }

  useEffect(() => {
    const mine = ++seq.current // a response for an earlier chat finds a newer number and is dropped
    getJSON<{ uc?: UcSkillEntry[] }>(`/api/skills${sid ? `?sessionId=${encodeURIComponent(sid)}` : ''}`).then(
      (r) => {
        if (mine !== seq.current) return
        const uc = r.uc || []
        setState({ sid, loaded: true, base: uc, modes: Object.fromEntries(uc.filter((s) => s.sessionMode).map((s) => [String(s.id), s.sessionMode as UcMode])) })
      },
      () => {
        if (mine === seq.current) setState({ sid, loaded: true, base: [], modes: {} })
      }
    )
  }, [sid])

  const list = useMemo(() => applySessionModes(current.base, current.modes), [current.base, current.modes])

  const setMode = useCallback(
    async (id: number, mode: UcMode | null): Promise<boolean> => {
      if (!(state.loaded && state.sid === sid)) return false // not loaded for this chat: nothing to change yet
      const prev = state.modes
      const next = { ...prev }
      if (mode) next[String(id)] = mode
      else delete next[String(id)]
      const put = (modes: Record<string, UcMode>) => setState((st) => (st.sid === sid && st.loaded ? { ...st, modes } : st))
      put(next)
      if (!sid) return true // a chat that does not exist yet: it travels with the first message
      try {
        await patchJSON(`/api/sessions/${encodeURIComponent(sid)}`, { skillModes: next })
        return true
      } catch {
        put(prev)
        return false
      }
    },
    [state, sid]
  )

  return { list, modes: current.modes, any: current.base.length > 0, setMode }
}
