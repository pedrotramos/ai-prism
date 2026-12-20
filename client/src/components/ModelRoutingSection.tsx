import { useEffect, useId, useState } from 'react'
import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { getJSON } from '../api.ts'
import { Field, SaveStatus, inputCls } from './SettingsControls.tsx'
import { TIER_ORDER, putRouting, routingErrorKey } from '../lib/modelRouting.ts'
import type { Tier } from '../lib/modelRouting.ts'
import { useSettingsUnsaved } from '../lib/settingsUnsaved.tsx'

// Admin section of the Models tab: Smart Routing (v2-scope routing T5). The admin picks the mode (off / shadow / on) and which
// enabled chat model serves each tier (Complex, Balanced, Fast); OpenJev then picks the tier and the reasoning level per message.
// GET/PUT /api/admin/model-routing (T2). "On" is badged beta until the held-out gate passes (T6). Tokens only, no fixed colours.
type Translate = (key: string, vars?: Record<string, unknown>) => string
type Mode = 'off' | 'shadow' | 'on'
type Status = 'ok' | 'unset' | 'disabled' | 'no_vision'

interface RoutingView {
  mode: Mode
  effectiveMode?: Mode
  tiers: Record<Tier, string | null>
  tierStatus: Record<Tier, Status>
}
/** The slice of a GET /api/admin/model-endpoints row the selects read. */
export interface RoutingEndpoint {
  id: string
  displayName: string
  modality?: string
  enabled: boolean
}

const MODES: Mode[] = ['off', 'shadow', 'on']

export default function ModelRoutingSection({ open, endpoints, onChanged }: { open: boolean; endpoints: RoutingEndpoint[]; onChanged?: () => void }) {
  const t = useT() as Translate
  const headingId = useId()
  const [loaded, setLoaded] = useState<RoutingView | null>(null)
  const [mode, setMode] = useState<Mode>('shadow')
  const [tiers, setTiers] = useState<Record<Tier, string | null>>({ complex: null, balanced: null, fast: null })
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [error, setError] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)

  const apply = (v: RoutingView) => {
    setLoaded(v)
    setMode(v.mode)
    setTiers(v.tiers)
  }
  useEffect(() => {
    if (!open) return
    let live = true
    getJSON<RoutingView>('/api/admin/model-routing')
      .then((v) => live && (setLoadFailed(false), apply(v)))
      .catch(() => live && setLoadFailed(true))
    return () => {
      live = false
    }
  }, [open])

  // the models a tier can use: the enabled chat ones (image models never serve a tier)
  const choices = endpoints.filter((e) => e.enabled && e.modality !== 'image')

  const save = async (): Promise<boolean> => {
    setError('')
    if (mode === 'on' && TIER_ORDER.some((k) => !tiers[k])) {
      setState('error')
      setError(t('models.routing.error.tiers_incomplete'))
      return false
    }
    setState('saving')
    const r = await putRouting({ mode, tiers })
    if (!r.ok) {
      setState('error')
      setError(t(routingErrorKey(r)))
      return false
    }
    setState('saved')
    try {
      apply(await getJSON<RoutingView>('/api/admin/model-routing')) // fresh tierStatus
    } catch {
      /* the saved values stay on screen */
    }
    onChanged?.() // the picker offers Auto from /api/models
    return true
  }
  // the modal footer shows Save / Discard while the routing mode or tiers differ from what is saved, and guards closing
  useSettingsUnsaved({
    dirty: !!loaded && (mode !== loaded.mode || TIER_ORDER.some((k) => (tiers[k] || null) !== (loaded.tiers[k] || null))),
    save,
    discard: () => {
      if (loaded) apply(loaded)
      setError('')
      setState('idle')
    },
  })

  const warn = (status: Status | undefined) => {
    if (!status || status === 'ok') return null
    return (
      <p className="mt-1 flex items-start gap-1 text-caption text-warning" data-tier-status={status}>
        <Icon.AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden /> {t(`models.routing.status.${status}`)}
      </p>
    )
  }

  return (
    <section role="region" aria-labelledby={headingId} className="rounded-card border border-[var(--border)] bg-raised p-4 space-y-4">
      <div>
        <h4 id={headingId} className="text-body font-semibold">
          {t('models.routing.title')}
        </h4>
        <p className="text-label text-[var(--muted)] mt-1 max-w-measure">{t('models.routing.subtitle')}</p>
      </div>

      {loadFailed && (
        // a status, not an alert: the tab keeps one alert for its own save errors, and a missing routing panel blocks nothing else
        <p role="status" className="text-label text-[var(--danger)]">
          {t('models.routing.loadFailed')}
        </p>
      )}

      {loaded && (
        <>
          <div role="radiogroup" aria-label={t('models.routing.mode')} className="grid gap-2 sm:grid-cols-3">
            {MODES.map((m) => (
              <label
                key={m}
                className={`flex items-start gap-2 rounded-control border px-3 py-2 cursor-pointer has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--accent)] ${
                  mode === m ? 'border-[var(--accent)] bg-sunk' : 'border-[var(--border)] hover:bg-sunk'
                }`}
              >
                <input
                  type="radio"
                  name={`${headingId}-mode`}
                  value={m}
                  checked={mode === m}
                  onChange={() => setMode(m)}
                  aria-labelledby={`${headingId}-${m}`}
                  aria-describedby={`${headingId}-${m}-d`}
                  className="mt-1 accent-[var(--accent)]"
                />
                <span className="min-w-0">
                  <span id={`${headingId}-${m}`} className="flex items-center gap-1.5 text-label font-semibold">
                    {t(`models.routing.mode.${m}`)}
                    {m === 'on' && <span className="text-caption font-medium text-accent-text bg-accent-soft rounded-badge px-1.5">{t('models.routing.beta')}</span>}
                  </span>
                  <span id={`${headingId}-${m}-d`} className="block text-caption text-[var(--muted)]">
                    {t(`models.routing.mode.${m}.hint`)}
                  </span>
                </span>
              </label>
            ))}
          </div>
          {loaded.effectiveMode && loaded.effectiveMode !== loaded.mode && (
            <p className="text-caption text-warning flex items-start gap-1">
              <Icon.AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden /> {t('models.routing.envOverride', { mode: t(`models.routing.mode.${loaded.effectiveMode}`) })}
            </p>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            {TIER_ORDER.map((k) => {
              const cur = tiers[k]
              const stale = cur && !choices.some((c) => c.id === cur)
              return (
                <div key={k}>
                  <Field label={t(`models.routing.tier.${k}`)} hint={t(`models.routing.tier.${k}.hint`)}>
                    {(p) => (
                      <select {...p} value={cur || ''} onChange={(e) => setTiers((prev) => ({ ...prev, [k]: e.target.value || null }))} className={inputCls}>
                        <option value="">{t('models.routing.choose')}</option>
                        {stale && <option value={cur}>{cur}</option>}
                        {choices.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.displayName}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                  {warn(cur === loaded.tiers[k] ? loaded.tierStatus?.[k] : undefined)}
                </div>
              )
            })}
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => void save()}
              disabled={state === 'saving'}
              className="shrink-0 inline-flex items-center gap-1.5 rounded-control bg-action text-on-action hover:opacity-90 disabled:opacity-50 text-label font-semibold px-3 min-h-9 transition duration-fast"
            >
              {t('models.routing.save')}
            </button>
            <SaveStatus state={state} error={error} />
          </div>
        </>
      )}
    </section>
  )
}
