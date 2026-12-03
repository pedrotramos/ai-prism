import { useState } from 'react'
import * as Icon from './Icons.tsx'
import UcSkillModeSelect from './UcSkillModeSelect.tsx'
import { putJSON } from '../api.ts'
import { useT } from '../lib/i18n.tsx'
import type { UcMode, UcSkillEntry } from '../lib/ucSkills.ts'

type Translate = (key: string, vars?: Record<string, unknown>) => string

// Settings > Skills, user section: the Unity Catalog skills the admin released. Each shows whether the signed-in user can read it in
// Unity Catalog (ok / denied / unknown: the server asks with THIS user's token) and the mode they want: automatic (the assistant may
// apply it), manual (under "/", only when picked) or off. A skill the user cannot read is greyed out and its control is disabled.
interface Props {
  skills: UcSkillEntry[]
  onChanged: (id: number, mode: UcMode) => void
}

const ACCESS_TONE = { ok: 'text-[var(--success)]', denied: 'text-[var(--danger)]', unknown: 'text-[var(--muted)]' } as const

export default function UcSkillsUserCard({ skills, onChanged }: Props) {
  const t = useT() as Translate
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<number | null>(null)

  const choose = async (s: UcSkillEntry, next: UcMode | 'inherit') => {
    if (next === 'inherit' || busy != null) return
    setBusy(s.id)
    setError('')
    try {
      await putJSON(`/api/skills/uc/${s.id}/mode`, { mode: next })
      onChanged(s.id, next)
    } catch {
      setError(t('ucskills.saveFailed'))
    } finally {
      setBusy(null)
    }
  }

  if (!skills.length) return null
  return (
    <section aria-labelledby="uc-skills-user-title" className="space-y-2" data-uc-skills-user>
      <div>
        <h3 id="uc-skills-user-title" className="font-semibold flex items-center gap-2">
          <Icon.Database size={16} aria-hidden /> {t('ucskills.title')}
        </h3>
        <p className="text-label text-[var(--muted)] mt-0.5">{t('ucskills.intro')}</p>
      </div>
      {error && (
        <p role="alert" className="text-label text-[var(--danger)]">
          {error}
        </p>
      )}
      <ul className="space-y-2">
        {skills.map((s) => {
          const denied = s.access !== 'ok'
          return (
            <li key={s.id} className={`rounded-xl border border-[var(--border)] p-3 ${denied ? 'bg-[var(--surface-2)]' : ''}`} data-uc-skill={s.id} data-access={s.access}>
              <div className="flex items-start gap-3">
                <Icon.SkillGlyph size={16} className="shrink-0 mt-0.5 text-[var(--accent)]" aria-hidden />
                <div className="flex-1 min-w-0">
                  <div className="font-medium text-body flex flex-wrap items-center gap-2">
                    <span className={`truncate ${denied ? 'text-[var(--muted)]' : ''}`}>{s.title}</span>
                    <span className="text-caption inline-flex items-center gap-0.5 text-[var(--muted)] border border-[var(--border)] rounded px-1">{t('ucskills.badge')}</span>
                  </div>
                  {s.description && <div className="text-caption text-[var(--faint)]">{s.description}</div>}
                  <div className={`text-caption mt-1 flex items-center gap-1 ${ACCESS_TONE[s.access]}`}>
                    {s.access === 'ok' ? <Icon.Check size={12} aria-hidden /> : <Icon.Lock size={12} aria-hidden />}
                    {t(`ucskills.access.${s.access}`)}
                  </div>
                  {s.access === 'denied' && <div className="text-caption text-[var(--muted)] mt-0.5">{t('ucskills.deniedHint')}</div>}
                  {s.capped && <div className="text-caption text-[var(--muted)] mt-0.5">{t('ucskills.capped')}</div>}
                  {s.changed && <div className="text-caption text-[var(--muted)] mt-0.5">{t('ucskills.changed')}</div>}
                  {!denied && <div className="text-caption text-[var(--faint)] mt-0.5">{t(`ucskills.mode.${s.mode}.desc`)}</div>}
                </div>
                <UcSkillModeSelect skill={s} value={s.mode} onChange={(m) => choose(s, m)} disabled={denied || busy === s.id} />
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
