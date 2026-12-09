import { useEffect, useId, useRef, useState } from 'react'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { dangerBtn, ghostBtn, inputCls } from '../projects/ui.tsx'
import ToolTargets from './ToolTargets.tsx'
import { STUDIO_TOOL_KINDS, TARGETED_TOOL_KINDS, disconnect, fieldsOf, isOutwardTool, setField, toggleTool } from './studioLogic.ts'
import type { Field, Graph, GraphNode, NodeCatalog } from './studioLogic.ts'

// The inspector of the selected node, generated from the node catalog's JSON Schema (fieldsOf): one labelled control per config field, the node's
// validation errors, its connections (the keyboard way to wire the graph: a select per output instead of dragging a handle) and Remove.

interface Props {
  node: GraphNode
  graph: Graph
  catalog: NodeCatalog
  errors: string[]
  focusToken: number
  readOnly?: boolean
  onConfig: (config: Record<string, unknown>) => void
  onGraph: (graph: Graph) => void
  onConnect: (source: string, target: string, handle: string | null) => void
  onRemove: () => void
}

export default function Inspector({ node, graph, catalog, errors, focusToken, readOnly, onConfig, onGraph, onConnect, onRemove }: Props) {
  const t = useT()
  const uid = useId()
  const def = catalog.nodes[node.type]
  const fields = def ? fieldsOf(def.config) : []
  const root = useRef<HTMLDivElement>(null)
  // a node just added from the palette: the first control takes the focus, so the keyboard flow continues in the inspector
  useEffect(() => {
    if (!focusToken) return
    root.current?.querySelector<HTMLElement>('input:not([type=checkbox]), textarea, select')?.focus()
  }, [focusToken, node.id])

  const cfg = node.config as Record<string, unknown>
  const out = graph.edges.filter((e) => e.source === node.id)
  const targets = graph.nodes.filter((n) => n.id !== node.id && (catalog.nodes[n.type]?.inputs ?? 0) > 0)

  return (
    <div ref={root} data-tour="studio-inspector" className="p-3 space-y-4" aria-label={t('agentStudio.inspector.title')} role="group">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-body font-semibold text-[var(--text)] break-words">{t(`agentStudio.node.${node.type}`)}</h2>
          <p className="text-label text-[var(--muted)]">
            {t('agentStudio.inspector.id')}: <code>{node.id}</code>
          </p>
        </div>
        {!readOnly && (
          <button type="button" className={`${dangerBtn} shrink-0`} onClick={onRemove} data-remove-node>
            <Icon.Trash size={16} /> {t('agentStudio.inspector.remove')}
          </button>
        )}
      </div>
      <p className="text-label text-[var(--muted)]">{t(`agentStudio.nodeHint.${node.type}`)}</p>

      {errors.length > 0 && (
        <div role="alert" className="rounded-control border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-label text-[var(--danger)]" data-inspector-errors>
          <p className="font-semibold">{t('agentStudio.inspector.errors')}</p>
          <ul className="list-disc pl-5">
            {errors.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        </div>
      )}

      {fields.length === 0 && <p className="text-label text-[var(--muted)]">{t('agentStudio.inspector.noConfig')}</p>}
      {fields.map((f) => (
        <FieldControl key={f.key} id={`${uid}-${f.key}`} field={f} nodeType={node.type} value={cfg[f.key]} config={cfg} catalog={catalog} readOnly={readOnly} onConfig={onConfig} />
      ))}

      {(def?.outputs.length ?? 0) > 0 && (
        <section aria-labelledby={`${uid}-conn`} className="space-y-2">
          <h3 id={`${uid}-conn`} className="text-label font-semibold text-[var(--text)]">
            {t('agentStudio.inspector.connections')}
          </h3>
          {def!.outputs.map((h) => {
            const here = out.filter((e) => (e.sourceHandle ?? 'out') === h || def!.outputs.length === 1)
            const name = def!.outputs.length > 1 ? t(`agentStudio.handle.${h}`) : t('agentStudio.inspector.next')
            return (
              <div key={h} className="space-y-1">
                {here.map((e) => (
                  <div key={e.id ?? `${e.source}${e.target}`} className="flex items-center gap-2 text-label text-[var(--text)]" data-edge-row>
                    <span className="min-w-0 flex-1 break-words">
                      {name} → <code>{e.target}</code>
                    </span>
                    {!readOnly && (
                      <button type="button" className={ghostBtn} onClick={() => onGraph(disconnect(graph, e.id ?? ''))} aria-label={t('agentStudio.inspector.disconnect', { from: node.id, to: e.target })}>
                        <Icon.Close size={14} />
                      </button>
                    )}
                  </div>
                ))}
                {!readOnly && (
                  <div>
                    <label htmlFor={`${uid}-to-${h}`} className="block text-label text-[var(--muted)]">
                      {t('agentStudio.inspector.connectTo', { name })}
                    </label>
                    <select
                      id={`${uid}-to-${h}`}
                      className={inputCls}
                      value=""
                      data-connect-select={h}
                      onChange={(e) => {
                        if (e.target.value) onConnect(node.id, e.target.value, def!.outputs.length > 1 ? h : null)
                      }}
                    >
                      <option value="">{t('agentStudio.inspector.choose')}</option>
                      {targets.map((n) => (
                        <option key={n.id} value={n.id}>
                          {t(`agentStudio.node.${n.type}`)} ({n.id})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )
          })}
        </section>
      )}
    </div>
  )
}

function FieldControl({ id, field: f, nodeType, value, config, catalog, readOnly, onConfig }: { id: string; field: Field; nodeType: string; value: unknown; config: Record<string, unknown>; catalog: NodeCatalog; readOnly?: boolean; onConfig: (c: Record<string, unknown>) => void }) {
  const t = useT()
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({})
  const refs = (Array.isArray(config.tools) ? config.tools : []) as { kind?: string }[]
  const label = t(`agentStudio.field.${nodeType}.${f.key}`)
  const hint = t(`agentStudio.fieldHint.${nodeType}.${f.key}`)
  const hasHint = hint !== `agentStudio.fieldHint.${nodeType}.${f.key}`
  const head = (
    <label htmlFor={id} className="block text-label font-semibold text-[var(--text)]">
      {label}
      {f.required ? <span className="text-[var(--muted)] font-normal"> · {t('agentStudio.inspector.required')}</span> : <span className="text-[var(--muted)] font-normal"> · {t('agentStudio.inspector.optional')}</span>}
    </label>
  )
  const describedBy = hasHint ? `${id}-h` : undefined
  const tail = hasHint ? (
    <p id={`${id}-h`} className="text-label text-[var(--muted)]">
      {hint}
    </p>
  ) : null
  if (f.kind === 'tools') {
    // only the groups an agent node can run (STUDIO_TOOL_KINDS), in the catalog's order; a group the org policy turned off cannot be added
    const picks = catalog.pickers.tools.filter((p) => STUDIO_TOOL_KINDS.includes(p.key))
    const known = new Set(picks.map((p) => p.key))
    const extra = refs.filter((r) => r?.kind && !known.has(r.kind))
    return (
      <fieldset className="space-y-1.5">
        <legend className="text-label font-semibold text-[var(--text)]">{label}</legend>
        {hasHint && <p className="text-label text-[var(--muted)]">{hint}</p>}
        {picks.map((p) => {
          const targeted = TARGETED_TOOL_KINDS.includes(p.key)
          const has = refs.some((r) => r?.kind === p.key)
          // a group that needs a target is open while it has targets, or after its box was ticked (the picker adds the first one)
          const on = targeted ? has || openGroups[p.key] === true : has
          return (
            <div key={p.key}>
              <label className={`flex items-start gap-2 min-h-8 text-label text-[var(--text)] ${p.disabled ? 'opacity-60' : ''}`}>
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                  checked={on}
                  disabled={readOnly || (p.disabled && !on)}
                  onChange={(e) => {
                    if (targeted) setOpenGroups((g) => ({ ...g, [p.key]: e.target.checked }))
                    onConfig(toggleTool(config, p.key, e.target.checked))
                  }}
                />
                <span>
                  {t(`agentStudio.tool.${p.key}`)}
                  {isOutwardTool(p.key) && <span className="text-[var(--warning)]"> · {t('agentStudio.tool.outward')}</span>}
                  {p.disabled && <span className="text-[var(--muted)]"> · {t('agentStudio.tool.policyOff')}</span>}
                </span>
              </label>
              {targeted && on && !p.disabled && <ToolTargets kind={p.key} config={config} readOnly={readOnly} onConfig={onConfig} />}
            </div>
          )
        })}
        {extra.length > 0 && (
          <p className="text-label text-[var(--muted)]">
            {t('agentStudio.tool.kept', { n: extra.length })}: {extra.map((r) => r.kind).join(', ')}
          </p>
        )}
      </fieldset>
    )
  }
  if (f.kind === 'enum') {
    return (
      <div className="space-y-1">
        {head}
        <select id={id} className={inputCls} disabled={readOnly} aria-describedby={describedBy} value={typeof value === 'string' ? value : (f.options?.[0] ?? '')} onChange={(e) => onConfig(setField(config, f, e.target.value))}>
          {f.options?.map((o) => (
            <option key={o} value={o}>
              {t(`agentStudio.option.${nodeType}.${f.key}.${o}`)}
            </option>
          ))}
        </select>
        {tail}
      </div>
    )
  }
  if (f.kind === 'number') {
    return (
      <div className="space-y-1">
        {head}
        <input id={id} type="number" inputMode="decimal" className={inputCls} disabled={readOnly} aria-describedby={describedBy} min={f.min} max={f.max} step="0.1" value={typeof value === 'number' ? value : ''} onChange={(e) => onConfig(setField(config, f, e.target.value))} />
        {tail}
      </div>
    )
  }
  const counted = f.maxLength && typeof value === 'string' && value.length > f.maxLength * 0.9
  return (
    <div className="space-y-1">
      {head}
      {f.kind === 'textarea' ? (
        <textarea id={id} rows={f.key === 'prompt' || f.key === 'template' || f.key === 'instructions' ? 6 : 3} className={`${inputCls} py-2 resize-y`} disabled={readOnly} aria-describedby={describedBy} maxLength={f.maxLength} value={typeof value === 'string' ? value : ''} onChange={(e) => onConfig(setField(config, f, e.target.value))} />
      ) : (
        <input id={id} type="text" className={inputCls} disabled={readOnly} aria-describedby={describedBy} maxLength={f.maxLength} value={typeof value === 'string' ? value : ''} onChange={(e) => onConfig(setField(config, f, e.target.value))} />
      )}
      {counted && (
        <p className="text-label text-[var(--muted)]" aria-live="polite">
          {String((value as string).length)} / {f.maxLength}
        </p>
      )}
      {tail}
    </div>
  )
}
