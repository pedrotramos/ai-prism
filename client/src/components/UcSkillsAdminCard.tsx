import { useCallback, useEffect, useId, useState } from 'react'
import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { getJSON, postJSON, putJSON, del } from '../api.ts'
import { inputCls } from './SettingsControls.tsx'
import { useSettingsUnsaved } from '../lib/settingsUnsaved.tsx'

// useT() comes from i18n.tsx; keys are dynamic here, so `t` is the plain two-argument form.
type Translate = (key: string, vars?: Record<string, unknown>) => string

// Admin section of Settings > Skills: Unity Catalog skills. The admin lists the source schemas, sees what each holds with
// its state against the releases (new / released / changed at source), releases a skill (the server pins its text), reviews
// the diff when the source changed, un-releases, and re-syncs. UC decides who may READ a skill; this release is what lets
// the skill steer the model at all (the two gates are ANDed on the user side, SK2).
type SkillState = 'new' | 'released' | 'changed' | 'unreleased'
type ProbeState = 'on' | 'not_found' | 'forbidden' | 'unavailable' | 'no_credentials' | 'not_applicable'
interface Discovered {
  name: string
  state: SkillState
  releaseId?: number
}
// a row of GET /api/admin/uc-skills `releases` (the fields this card reads)
interface PinnedRelease {
  id: number
  source: string
  skillName: string
  status: 'released' | 'changed' | 'unreleased'
}
interface SourceView {
  skills: Discovered[]
  error?: string
}
interface DiffLine {
  t: 'same' | 'add' | 'del'
  text: string
}
interface OpenDiff {
  source: string
  skill: string
  releaseId: number
  lines: DiffLine[]
}

type RowState = SkillState | 'missing' | 'unavailable'
const STATE_CLS: Record<RowState, string> = {
  missing: 'text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_50%,transparent)]',
  unavailable: 'text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_50%,transparent)]',
  new: 'text-[var(--muted)] border-[var(--border)]',
  released: 'text-[var(--success)] border-[color-mix(in_srgb,var(--success)_50%,transparent)]',
  changed: 'text-[var(--warning)] border-[color-mix(in_srgb,var(--warning)_50%,transparent)]',
  unreleased: 'text-[var(--faint)] border-[var(--border)]',
}

const labelOf = (uri: string): string => uri.replace(/^uc-skills:/, '').replace(/^volume:\/Volumes\//, '')

// "main.skills" -> uc-skills:main.skills; "/Volumes/c/s/v[/dir]" -> volume:/Volumes/c/s/v[/dir]
const toSourceUri = (input: string): string => {
  const v = input.trim()
  if (/^(uc-skills:|volume:)/.test(v)) return v
  return v.startsWith('/Volumes/') ? `volume:${v}` : `uc-skills:${v}`
}

export default function UcSkillsAdminCard({ open }: { open: boolean }) {
  const t = useT() as Translate
  const headId = useId()
  const [sources, setSources] = useState<string[] | null>(null)
  const [pinned, setPinned] = useState<PinnedRelease[]>([])
  const [probes, setProbes] = useState<Record<string, { state: ProbeState }>>({})
  const [views, setViews] = useState<Record<string, SourceView>>({})
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [diff, setDiff] = useState<OpenDiff | null>(null)

  const errText = (e: unknown): string => {
    const code = (e as { message?: string } | null)?.message || ''
    const key = `ucSkills.err.${code}`
    const text = t(key)
    return text === key ? t('ucSkills.err.generic') : text
  }

  const discover = useCallback(async (source: string) => {
    try {
      const r = await getJSON<{ skills: Discovered[]; error?: string }>(`/api/admin/uc-skills/discover?source=${encodeURIComponent(source)}`)
      setViews((v) => ({ ...v, [source]: { skills: r.skills || [], error: r.error } }))
    } catch (e) {
      setViews((v) => ({ ...v, [source]: { skills: [], error: (e as Error).message } }))
    }
  }, [])

  const load = useCallback(async () => {
    try {
      const r = await getJSON<{ sources: string[]; releases?: PinnedRelease[]; probes: Record<string, { state: ProbeState }> }>('/api/admin/uc-skills')
      setSources(r.sources || [])
      setPinned(r.releases || [])
      setProbes(r.probes || {})
      setError('')
      await Promise.all((r.sources || []).map(discover))
    } catch (e) {
      setError(errText(e))
      setSources([])
    }
  }, [discover]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (open) load()
  }, [open, load])

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key)
    setError('')
    setNotice('')
    try {
      await fn()
      return true
    } catch (e) {
      setError(errText(e))
      return false
    } finally {
      setBusy(null)
    }
  }

  const saveSources = async (next: string[]): Promise<boolean> => {
    if (await run('sources', () => putJSON('/api/admin/uc-skills/sources', { sources: next }))) {
      setInput('')
      await load()
      return true
    }
    return false
  }
  // the modal footer shows Save / Discard while a source is typed but not added, and guards closing
  useSettingsUnsaved({
    dirty: input.trim() !== '',
    save: async () => {
      const uri = toSourceUri(input)
      if (!sources || sources.includes(uri)) {
        setInput('')
        return true
      }
      return saveSources([...sources, uri])
    },
    discard: () => setInput(''),
  })

  const release = async (source: string, skill: string) => {
    if (await run(`${source}/${skill}`, () => postJSON('/api/admin/uc-skills/release', { source, skill }))) {
      setDiff(null)
      await load()
    }
  }

  const unrelease = async (releaseId: number, key: string) => {
    if (await run(key, () => del(`/api/admin/uc-skills/${releaseId}`))) await load()
  }

  const resync = async () => {
    let r: { changed: number; checked: number } | null = null
    if (await run('resync', async () => (r = await postJSON<{ changed: number; checked: number }>('/api/admin/uc-skills/resync', {})))) {
      const done = r as { changed: number; checked: number } | null
      setNotice(done?.changed ? t('ucSkills.resync.changed', { n: done.changed }) : t('ucSkills.resync.same'))
      await load()
    }
  }

  const review = async (source: string, skill: string, releaseId: number) => {
    setError('')
    try {
      const r = await getJSON<{ lines: DiffLine[] }>(`/api/admin/uc-skills/${releaseId}/diff`)
      setDiff({ source, skill, releaseId, lines: r.lines || [] })
    } catch (e) {
      setError(errText(e))
    }
  }

  if (sources === null) return null

  // Active pinned releases whose source is no longer in the configured list. Removing a source succeeds even while it has
  // pins, so this is a normal state: the pinned copy keeps steering the model until the admin withdraws it. These pins stay
  // visible, grouped by source under "source removed from the configuration", with the remove-release action (which never
  // needs the source).
  const removedGroups = new Map<string, PinnedRelease[]>()
  for (const p of pinned) {
    if (p.status === 'unreleased' || sources.includes(p.source)) continue
    removedGroups.set(p.source, [...(removedGroups.get(p.source) || []), p])
  }

  return (
    <section role="region" aria-labelledby={headId} className="rounded-card border border-[var(--border)] bg-raised p-3 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 id={headId} className="text-body font-semibold flex items-center gap-2">
            <Icon.Shield size={14} /> {t('ucSkills.title')}
          </h4>
          <p className="text-label text-[var(--muted)] mt-0.5">{t('ucSkills.hint')}</p>
        </div>
        <button
          type="button"
          onClick={resync}
          disabled={busy === 'resync' || (sources.length === 0 && removedGroups.size === 0)}
          className="rounded-lg border border-[var(--border)] hover:bg-[var(--surface-2)] text-label font-semibold px-3 py-1.5 disabled:opacity-50 shrink-0"
        >
          {busy === 'resync' ? t('ucSkills.resync.running') : t('ucSkills.resync')}
        </button>
      </div>

      {error && (
        <p role="alert" className="text-label text-[var(--danger)]">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-label text-[var(--muted)]">
          {notice}
        </p>
      )}

      {sources.length === 0 && removedGroups.size === 0 && <p className="text-label text-[var(--muted)]">{t('ucSkills.empty')}</p>}

      {sources.map((source) => {
        const probe = probes[source]?.state
        const view = views[source]
        // A pinned release is the admin's decision and is always listed, even when the source cannot be read now: it carries
        // 'Source unavailable' (the listing failed) or 'Not found at source' (listed, but the folder is gone) and keeps its
        // remove action, so a pin never becomes unreachable.
        const found = new Set((view?.skills || []).map((x) => x.name))
        const orphans: Discovered[] = view
          ? pinned.filter((p) => p.source === source && p.status !== 'unreleased' && !found.has(p.skillName)).map((p) => ({ name: p.skillName, state: p.status, releaseId: p.id }))
          : []
        const rows: (Discovered & { orphan?: boolean })[] = [...(view?.skills || []), ...orphans.map((o) => ({ ...o, orphan: true }))]
        return (
          <div key={source} className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-2">
            <div className="flex items-center gap-2">
              <span className="flex-1 min-w-0 font-mono text-label truncate" title={source}>
                {labelOf(source)}
              </span>
              <button
                type="button"
                aria-label={t('ucSkills.source.remove', { name: labelOf(source) })}
                onClick={() => saveSources(sources.filter((s) => s !== source))}
                disabled={busy === 'sources'}
                className="rounded p-1 text-[var(--muted)] hover:text-[var(--danger)] hover:bg-[var(--surface-3)] min-w-8 min-h-8 grid place-items-center"
              >
                <Icon.Trash size={14} />
              </button>
            </div>
            {probe && probe !== 'on' && probe !== 'not_applicable' && (
              <p className="text-caption text-[var(--warning)] flex items-start gap-1.5">
                <Icon.AlertTriangle size={12} className="shrink-0 mt-px" />
                <span>{t(`ucSkills.probe.${probe}`)}</span>
              </p>
            )}
            {view?.error && <p className="text-caption text-[var(--danger)]">{t(`ucSkills.list.${view.error}`) === `ucSkills.list.${view.error}` ? t('ucSkills.list.unavailable') : t(`ucSkills.list.${view.error}`)}</p>}
            {view && !view.error && rows.length === 0 && <p className="text-caption text-[var(--muted)]">{t('ucSkills.source.none')}</p>}
            {view && rows.length > 0 && (
              <ul className="divide-y divide-[var(--border)]">
                {rows.map((s) => {
                  const key = `${source}/${s.name}`
                  return (
                    <li key={s.name} className="flex flex-wrap items-center gap-2 py-1.5">
                      <span className="font-mono text-label flex-1 min-w-0 truncate">{s.name}</span>
                      {s.orphan ? (
                        <>
                          <span className={`text-caption border rounded px-1.5 py-0.5 shrink-0 ${STATE_CLS[view?.error ? 'unavailable' : 'missing']}`}>
                            {t(view?.error ? 'ucSkills.state.unavailable' : 'ucSkills.state.missing')}
                          </span>
                          <span className="text-caption text-[var(--muted)] shrink-0">{t('ucSkills.pinnedKept')}</span>
                        </>
                      ) : (
                        <span className={`text-caption border rounded px-1.5 py-0.5 shrink-0 ${STATE_CLS[s.state]}`}>{t(`ucSkills.state.${s.state}`)}</span>
                      )}
                      {s.state === 'changed' && !s.orphan && s.releaseId !== undefined && (
                        <button
                          type="button"
                          onClick={() => review(source, s.name, s.releaseId as number)}
                          className="rounded-lg border border-[var(--border)] hover:bg-[var(--surface-3)] text-label font-semibold px-2.5 py-1"
                        >
                          {t('ucSkills.review')}
                        </button>
                      )}
                      {(s.state === 'new' || s.state === 'unreleased') && (
                        <button
                          type="button"
                          onClick={() => release(source, s.name)}
                          disabled={busy === key}
                          className="rounded-lg bg-action text-on-action hover:opacity-90 text-label font-semibold px-2.5 py-1 disabled:opacity-50"
                        >
                          {t('ucSkills.release')}
                        </button>
                      )}
                      {(s.state === 'released' || s.state === 'changed') && s.releaseId !== undefined && (
                        <button
                          type="button"
                          onClick={() => unrelease(s.releaseId as number, key)}
                          disabled={busy === key}
                          className="rounded-lg border border-[var(--border)] hover:bg-[var(--surface-3)] text-label px-2.5 py-1 disabled:opacity-50"
                        >
                          {t('ucSkills.unrelease')}
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )
      })}

      {[...removedGroups.entries()].map(([source, list]) => (
        <div key={source} className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-2">
          <span className="block font-mono text-label truncate" title={source}>
            {labelOf(source)}
          </span>
          <p className="text-caption text-[var(--warning)] flex items-start gap-1.5">
            <Icon.AlertTriangle size={12} className="shrink-0 mt-px" />
            <span>{t('ucSkills.removed.note')}</span>
          </p>
          <ul className="divide-y divide-[var(--border)]">
            {list.map((p) => {
              const key = `${source}/${p.skillName}`
              return (
                <li key={p.id} className="flex flex-wrap items-center gap-2 py-1.5">
                  <span className="font-mono text-label flex-1 min-w-0 truncate">{p.skillName}</span>
                  <span className={`text-caption border rounded px-1.5 py-0.5 shrink-0 ${STATE_CLS.unavailable}`}>{t('ucSkills.state.unavailable')}</span>
                  <span className="text-caption text-[var(--muted)] shrink-0">{t('ucSkills.pinnedKept')}</span>
                  <button
                    type="button"
                    onClick={() => unrelease(p.id, key)}
                    disabled={busy === key}
                    className="rounded-lg border border-[var(--border)] hover:bg-[var(--surface-3)] text-label px-2.5 py-1 disabled:opacity-50"
                  >
                    {t('ucSkills.unrelease')}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ))}

      {diff && (
        <div role="group" aria-label={t('ucSkills.diff.title')} className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-label font-semibold">
              {t('ucSkills.diff.heading', { name: diff.skill })}
            </span>
            <button type="button" onClick={() => setDiff(null)} className="text-label text-[var(--muted)] hover:text-[var(--text)] px-2 py-1">
              {t('common.close')}
            </button>
          </div>
          <pre className="text-caption font-mono overflow-x-auto max-h-64 whitespace-pre-wrap">
            {diff.lines.map((l, i) => (
              <div
                key={i}
                className={l.t === 'add' ? 'bg-[color-mix(in_srgb,var(--success)_15%,transparent)]' : l.t === 'del' ? 'bg-[color-mix(in_srgb,var(--danger)_15%,transparent)]' : ''}
              >
                <span aria-hidden className="select-none text-[var(--faint)]">{l.t === 'add' ? '+ ' : l.t === 'del' ? '- ' : '  '}</span>
                <span className="sr-only">{t(`ucSkills.diff.${l.t}`)}: </span>
                {l.text}
              </div>
            ))}
          </pre>
          <button
            type="button"
            onClick={() => release(diff.source, diff.skill)}
            disabled={busy === `${diff.source}/${diff.skill}`}
            className="rounded-lg bg-action text-on-action hover:opacity-90 text-label font-semibold px-3 py-1.5 disabled:opacity-50"
          >
            {t('ucSkills.diff.release')}
          </button>
        </div>
      )}

      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          const uri = toSourceUri(input)
          if (input.trim() && !sources.includes(uri)) saveSources([...sources, uri])
        }}
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t('ucSkills.add.placeholder')}
          aria-label={t('ucSkills.add.label')}
          className={`${inputCls} font-mono text-label`}
          spellCheck={false}
        />
        <button
          type="submit"
          disabled={busy === 'sources' || !input.trim()}
          className="rounded-lg border border-[var(--border)] hover:bg-[var(--surface-2)] text-label font-semibold px-3 py-1.5 disabled:opacity-50 shrink-0"
        >
          {t('ucSkills.add')}
        </button>
      </form>
      <p className="text-caption text-[var(--faint)]">{t('ucSkills.add.hint')}</p>
    </section>
  )
}
