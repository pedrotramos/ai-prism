import { useCallback, useEffect, useId, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { getJSON } from '../../api.ts'
import { ghostBtn, inputCls } from '../projects/ui.tsx'
import { TOOL_TARGET_ENDPOINT, addToolRef, removeToolRef, toolRefFromResult, toolRefId, toolRefsOfKind } from './studioLogic.ts'
import type { ToolRef } from './studioLogic.ts'

// The picker of one tool group that needs a target: Genie spaces, Vector Search indexes, external MCP connections, Unity Catalog functions. The list is the
// caller's own, read with her token by the routes the chat's tools picker already uses (nothing new on the server); picking one writes the ref the runtime
// needs (spaceId, indexName, connectionName, the UC function). Selected targets are listed with a Remove button each. Everything is a native control.

type Result = Record<string, unknown>
type State = { status: 'loading' } | { status: 'ready'; items: Result[] } | { status: 'error' }

const labelOf = (kind: string, r: Result): string => {
  const s = (v: unknown) => (typeof v === 'string' ? v : '')
  if (kind === 'genie') return s(r.title) || s(r.spaceId)
  if (kind === 'vector-search') return s(r.indexName)
  if (kind === 'mcp-external') return s(r.displayName) || s(r.connectionName)
  return s(r.fullName) || s(r.name)
}

function useTargets(kind: string, q: string): { state: State; retry: () => void } {
  const [state, setState] = useState<State>({ status: 'loading' })
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    let live = true
    setState({ status: 'loading' })
    const timer = setTimeout(() => {
      getJSON<{ results?: Result[] }>(`${TOOL_TARGET_ENDPOINT[kind]}?q=${encodeURIComponent(q)}`)
        .then((r) => live && setState({ status: 'ready', items: Array.isArray(r.results) ? r.results : [] }))
        .catch(() => live && setState({ status: 'error' }))
    }, q ? 300 : 0)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [kind, q, nonce])
  return { state, retry: useCallback(() => setNonce((n) => n + 1), []) }
}

interface Props {
  kind: string
  config: Record<string, unknown>
  readOnly?: boolean
  onConfig: (config: Record<string, unknown>) => void
}

export default function ToolTargets({ kind, config, readOnly, onConfig }: Props) {
  const t = useT()
  const uid = useId()
  const [q, setQ] = useState('')
  const { state, retry } = useTargets(kind, q)
  const one = t(`agentStudio.toolOne.${kind}`)
  const group = t(`agentStudio.tool.${kind}`)
  const refs = toolRefsOfKind(config, kind)
  const chosen = new Set(refs.map((r) => toolRefId(r)))
  const options = state.status === 'ready' ? state.items.map((r) => ({ r, ref: toolRefFromResult(kind, r) })).filter((x): x is { r: Result; ref: ToolRef } => !!x.ref && !chosen.has(toolRefId(x.ref))) : []
  return (
    <div className="ml-6 space-y-2" data-tool-targets={kind}>
      <div>
        <label htmlFor={`${uid}-q`} className="block text-label text-[var(--muted)]">
          {t('agentStudio.tool.search', { name: group })}
        </label>
        <input id={`${uid}-q`} type="search" className={inputCls} value={q} onChange={(e) => setQ(e.target.value)} disabled={readOnly} />
      </div>
      <div>
        <label htmlFor={`${uid}-pick`} className="block text-label text-[var(--muted)]">
          {t('agentStudio.tool.pick', { name: one })}
        </label>
        <select
          id={`${uid}-pick`}
          className={inputCls}
          value=""
          disabled={readOnly || state.status !== 'ready'}
          onChange={(e) => {
            const hit = options[Number(e.target.value)]
            if (hit) onConfig(addToolRef(config, hit.ref))
          }}
        >
          <option value="">{state.status === 'loading' ? t('agentStudio.tool.loading') : options.length ? t('agentStudio.tool.choose') : t('agentStudio.tool.none')}</option>
          {options.map((o, i) => (
            <option key={toolRefId(o.ref)} value={i}>
              {labelOf(kind, o.r)}
            </option>
          ))}
        </select>
        {state.status === 'error' && (
          <p role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-label text-[var(--danger)]">
            {t('agentStudio.tool.loadFailed')}
            <button type="button" className={ghostBtn} onClick={retry}>
              {t('agentStudio.tool.retry')}
            </button>
          </p>
        )}
      </div>
      {refs.length === 0 ? (
        <p className="text-label text-[var(--muted)]">{t('agentStudio.tool.needOne')}</p>
      ) : (
        <ul aria-label={t('agentStudio.tool.selected', { name: group })} className="space-y-1">
          {refs.map((r) => (
            <li key={toolRefId(r)} className="flex items-center gap-2 rounded-control border border-[var(--border)] bg-raised px-2 py-1 text-label text-[var(--text)]">
              <span className="min-w-0 flex-1 break-words">{labelOf(kind, r)}</span>
              {!readOnly && (
                <button type="button" className={ghostBtn} onClick={() => onConfig(removeToolRef(config, r))} aria-label={t('agentStudio.tool.remove', { name: labelOf(kind, r) })}>
                  <Icon.Close size={14} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
