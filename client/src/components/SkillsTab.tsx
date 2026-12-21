import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import * as Icon from './Icons.tsx'
import UcSkillsAdminCard from './UcSkillsAdminCard.tsx'
import UcSkillsUserCard from './UcSkillsUserCard.tsx'
import type { UcSkillEntry } from '../lib/ucSkills.ts'
import { getJSON, postJSON, putJSON, del, postForm } from '../api.ts'
import UnsavedPrompt from './UnsavedPrompt.tsx'
import { useSettingsUnsaved } from '../lib/settingsUnsaved.tsx'
import { useT } from '../lib/i18n.tsx'
import { localizedSkill } from '../lib/systemSkills.ts'
import { useModalDialog } from '../lib/useModalDialog.ts'
import { Switch } from './SettingsControls.tsx'

// useT()/useI18n() come from i18n.jsx (untyped JS), which infers a one-argument `t`.
type Translate = (key: string, vars?: Record<string, unknown>) => string

// Settings tab: the user's authored skills (capabilities the model can be
// routed to — see server/domains/skills/skills.ts). Mirrors the claude.ai Skills UI: a list
// with search + an "Add" menu offering three ways to author — Create with
// Claude (drops into a guided chat), Write instructions (a form), Upload a
// SKILL.md/.zip. Admins additionally manage global (org-wide) skills.
interface Skill {
  id: number | string
  name: string
  title: string
  description: string
  scope?: string
  enabled?: boolean
  readOnly?: boolean
  body?: string
  triggers?: string[]
}

interface SkillsTabProps {
  open: boolean
  isAdmin?: boolean
  onCreateWithClaude?: () => void
}

export default function SkillsTab({ open, isAdmin, onCreateWithClaude }: SkillsTabProps) {
  const t = useT() as Translate
  const [skills, setSkills] = useState<Skill[] | null>(null)
  const [uc, setUc] = useState<UcSkillEntry[]>([])
  const addBtnRef = useRef<HTMLButtonElement>(null)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [addOpen, setAddOpen] = useState(false)
  const [editor, setEditor] = useState<{ skill: Skill | null } | null>(null) // { skill } | null  (write/edit modal)
  const [uploadOpen, setUploadOpen] = useState(false)

  const load = async () => {
    try {
      const r = await getJSON<{ skills?: Skill[]; uc?: UcSkillEntry[] }>('/api/skills')
      setSkills(r.skills || [])
      setUc(r.uc || [])
      setError('')
    } catch (e) {
      setError((e as Error).message)
      setSkills([])
    }
  }

  useEffect(() => {
    if (open) load()
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const remove = async (skill: Skill) => {
    if (!confirm(t('skills.removeConfirm', { title: skill.title }))) return
    try {
      await del(`/api/skills/${skill.id}`)
      setSkills((list) => (list as Skill[]).filter((s) => s.id !== skill.id))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const toggleEnabled = async (skill: Skill) => {
    try {
      await putJSON(`/api/skills/${skill.id}`, { ...skill, enabled: !skill.enabled })
      setSkills((list) => (list as Skill[]).map((s) => (s.id === skill.id ? { ...s, enabled: !s.enabled } : s)))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const q = query.trim().toLowerCase()
  const shown = (skills || []).map((s) => localizedSkill(t, s)).filter(
    (s) => !q || s.title.toLowerCase().includes(q) || s.description.toLowerCase().includes(q) || s.name.includes(q)
  )

  if (skills === null) {
    return <div className="text-body text-[var(--muted)]">{t('skills.loading')}</div>
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold flex items-center gap-2">
            <Icon.SkillGlyph size={16} /> Skills
          </h3>
          <p className="text-label text-[var(--muted)] mt-0.5">
            {t('skills.introBeforeSystem')}{' '}
            <span className="text-[var(--muted)]">{t('skills.introSystemWord')}</span>{t('skills.introAfterSystem')}
          </p>
        </div>
        {/* Add menu */}
        <div className="relative shrink-0">
          <button
            ref={addBtnRef}
            type="button"
            aria-haspopup="menu"
            aria-expanded={addOpen}
            onClick={() => setAddOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-action text-on-action hover:opacity-90 text-body font-semibold px-3 py-1.5"
          >
            <Icon.Plus size={15} /> {t('skills.add')} <Icon.ChevronDown size={13} />
          </button>
          {addOpen && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setAddOpen(false)} />
              <div className="absolute right-0 mt-1 z-20 w-60 rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-xl p-1.5 animate-fade-in">
                <button
                  onClick={() => {
                    setAddOpen(false)
                    onCreateWithClaude?.()
                  }}
                  className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-body text-left hover:bg-[var(--surface-3)]"
                >
                  <Icon.Wand size={16} className="text-[var(--accent)]" /> {t('skills.createWithAI')}
                </button>
                <button
                  onClick={() => {
                    setAddOpen(false)
                    setEditor({ skill: null })
                  }}
                  className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-body text-left hover:bg-[var(--surface-3)]"
                >
                  <Icon.Edit size={16} className="text-[var(--muted)]" /> {t('skills.writeInstructions')}
                </button>
                <button
                  onClick={() => {
                    setAddOpen(false)
                    setUploadOpen(true)
                  }}
                  className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-body text-left hover:bg-[var(--surface-3)]"
                >
                  <Icon.Upload size={16} className="text-[var(--muted)]" /> {t('skills.upload')}
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* search */}
      <div className="relative">
        <Icon.Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--faint)]" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          type="search"
          placeholder={t('skills.searchPlaceholder')}
          aria-label={t('skills.searchPlaceholder')}
          className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] pl-8 pr-3 py-1.5 text-body focus:border-[var(--accent)] placeholder:text-[var(--faint)]"
        />
      </div>

      {error && (
        <p role="alert" className="text-label text-[var(--danger)]">
          {error}
        </p>
      )}

      {shown.length === 0 && (
        <div className="text-body text-[var(--muted)] py-6 text-center">
          {q ? t('skills.noMatch', { query }) : t('skills.empty')}
        </div>
      )}

      <div className="space-y-2">
        {shown.map((s) => (
          <div key={s.id} className="rounded-xl border border-[var(--border)] p-3">
            <div className="flex items-start gap-3">
              <Icon.SkillGlyph size={16} className="shrink-0 mt-0.5 text-[var(--accent)]" />
              <div className="flex-1 min-w-0">
                <div className="font-medium text-body flex items-center gap-2">
                  <span className="truncate">{s.title}</span>
                  {s.scope === 'system' && (
                    <span className="text-caption inline-flex items-center gap-0.5 text-[var(--muted)] border border-[var(--border)] rounded px-1">
                      <Icon.SkillGlyph size={10} /> {t('skills.badgeSystem')}
                    </span>
                  )}
                  {s.scope === 'global' && (
                    <span className="text-caption inline-flex items-center gap-0.5 text-[var(--muted)] border border-[var(--border)] rounded px-1">
                      <Icon.Globe2 size={10} /> {t('skills.badgeGlobal')}
                    </span>
                  )}
                  {!s.enabled && <span className="text-caption text-[var(--faint)]">{t('skills.disabledTag')}</span>}
                </div>
                <div className="text-caption text-[var(--faint)] truncate">{s.description}</div>
              </div>
              {/* system skills are always read-only; global skills are
                  read-only for non-admins */}
              {!s.readOnly && (s.scope !== 'global' || isAdmin) && (
                <div className="flex items-center gap-1 shrink-0">
                  <Switch checked={s.enabled} onChange={() => toggleEnabled(s)} label={t('skills.enabledFor', { name: s.title })} />
                  <button
                    onClick={async () => {
                      // fetch full body for the editor (list omits it)
                      try {
                        const r = await getJSON<{ skill: Skill }>(`/api/skills/${s.id}`)
                        setEditor({ skill: r.skill })
                      } catch (e) {
                        setError((e as Error).message)
                      }
                    }}
                    title={t('common.edit')}
                    aria-label={`${t('common.edit')}: ${s.title}`}
                    className="grid place-items-center w-8 h-8 rounded-md hover:bg-[var(--surface-3)] text-[var(--muted)]"
                  >
                    <Icon.Pencil size={13} />
                  </button>
                  <button
                    onClick={() => remove(s)}
                    title={t('common.delete')}
                    aria-label={`${t('common.delete')}: ${s.title}`}
                    className="grid place-items-center w-8 h-8 rounded-md hover:bg-[var(--surface-3)] hover:text-[var(--danger)] text-[var(--muted)]"
                  >
                    <Icon.Trash size={13} />
                  </button>
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      <UcSkillsUserCard skills={uc} onChanged={(id, mode) => setUc((list) => list.map((s) => (s.id === id ? { ...s, mode, effective: s.sessionMode ?? mode } : s)))} />

      {isAdmin && <UcSkillsAdminCard open={open} />}

      {editor && (
        <SkillEditorModal
          skill={editor.skill}
          isAdmin={isAdmin}
          onClose={() => setEditor(null)}
          returnFocus={() => addBtnRef.current}
          onSaved={() => {
            setEditor(null)
            load()
          }}
          onError={setError}
        />
      )}
      {uploadOpen && (
        <SkillUploadModal
          isAdmin={isAdmin}
          onClose={() => setUploadOpen(false)}
          returnFocus={() => addBtnRef.current}
          onSaved={() => {
            setUploadOpen(false)
            load()
          }}
        />
      )}
    </div>
  )
}

// Write / edit modal — mirrors claude.ai's "Write skill instructions": name,
// description, instructions (the body). Scope selector only for admins.
interface SkillEditorModalProps {
  skill: Skill | null
  isAdmin?: boolean
  onClose: () => void
  onSaved: () => void
  onError?: (message: string) => void
  returnFocus?: () => Element | null | undefined
}

function SkillEditorModal({ skill, isAdmin, onClose, onSaved, onError, returnFocus }: SkillEditorModalProps) {
  const t = useT() as Translate
  const editing = !!skill
  const [name, setName] = useState(skill?.name || '')
  const [title, setTitle] = useState(skill?.title || '')
  const [description, setDescription] = useState(skill?.description || '')
  const [body, setBody] = useState(skill?.body || '')
  const [triggers, setTriggers] = useState((skill?.triggers || []).join(', '))
  const [scope, setScope] = useState(skill?.scope || 'user')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [tried, setTried] = useState(false) // show required-field errors after the first save attempt
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  // Unsaved edits: Esc, the scrim, X and Cancel ask save / discard / keep editing first
  const initial = useRef(JSON.stringify([skill?.name || '', skill?.title || '', skill?.description || '', skill?.body || '', (skill?.triggers || []).join(', '), skill?.scope || 'user']))
  const dirty = JSON.stringify([name, title, description, body, triggers, scope]) !== initial.current
  const [asking, setAsking] = useState(false)
  const requestClose = () => (dirty && !busy ? setAsking(true) : onClose())
  useModalDialog(dialogRef, { onClose: requestClose, returnFocus })
  // the Settings footer bar mirrors the editor's draft, so closing Settings asks too
  useSettingsUnsaved({ dirty, save: () => save(), discard: onClose })
  const required = (v: string) => (tried && !v.trim() ? t('skills.fieldRequired') : '')

  const save = async (): Promise<boolean> => {
    if (busy) return false
    setTried(true)
    if (!title.trim() || !description.trim() || !body.trim()) {
      setErr(t('skills.validationRequired'))
      return false
    }
    setErr('')
    setBusy(true)
    try {
      const payload = {
        scope,
        name: name.trim() || title.trim(),
        title: title.trim(),
        description: description.trim(),
        body: body.trim(),
        triggers: triggers.split(',').map((t) => t.trim()).filter(Boolean),
        enabled: skill?.enabled !== false,
      }
      if (skill) await putJSON(`/api/skills/${skill.id}`, payload)
      else await postJSON('/api/skills', payload)
      onSaved()
      return true
    } catch (e) {
      setErr((e as Error).message)
      onError?.((e as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-modal-nested grid place-items-center p-4">
      <div aria-hidden className="absolute inset-0 bg-scrim" onClick={requestClose} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative w-full max-w-xl rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-modal animate-fade-in p-5 space-y-4 max-h-[85vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between">
          <h3 id={titleId} className="font-bold text-heading">{editing ? t('skills.editTitle') : t('skills.writeTitle')}</h3>
          <button type="button" onClick={requestClose} aria-label={t('common.close')} className="grid place-items-center w-9 h-9 rounded-lg hover:bg-[var(--surface-3)] text-[var(--muted)]">
            <Icon.Close size={18} />
          </button>
        </div>

        <Field label={t('skills.fieldName')}>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('skills.fieldNamePlaceholder')}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-body focus:border-[var(--accent)] placeholder:text-[var(--faint)]"
          />
        </Field>
        <Field label={t('skills.fieldTitle')} error={required(title)}>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('skills.fieldTitlePlaceholder')}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-body focus:border-[var(--accent)] placeholder:text-[var(--faint)]"
          />
        </Field>
        <Field label={t('skills.fieldDescription')} hint={t('skills.fieldDescriptionHint')} error={required(description)}>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={2}
            placeholder={t('skills.fieldDescriptionPlaceholder')}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-body focus:border-[var(--accent)] resize-none placeholder:text-[var(--faint)]"
          />
        </Field>
        <Field label={t('skills.fieldInstructions')} hint={t('skills.fieldInstructionsHint')} error={required(body)}>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={7}
            placeholder={t('skills.fieldInstructionsPlaceholder')}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-body focus:border-[var(--accent)] resize-none placeholder:text-[var(--faint)]"
          />
        </Field>
        <Field label={t('skills.fieldTriggers')} hint={t('skills.fieldTriggersHint')}>
          <input
            value={triggers}
            onChange={(e) => setTriggers(e.target.value)}
            placeholder={t('skills.fieldTriggersPlaceholder')}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-body focus:border-[var(--accent)] placeholder:text-[var(--faint)]"
          />
        </Field>
        {isAdmin && (
          <Field label={t('skills.fieldScope')} hint={t('skills.fieldScopeHint')}>
            <select
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-body focus:border-[var(--accent)]"
            >
              <option value="user">{t('skills.scopeUser')}</option>
              <option value="global">{t('skills.scopeGlobal')}</option>
            </select>
          </Field>
        )}

        {err && (
          <p role="alert" className="text-label text-[var(--danger)]">
            {err}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button
            onClick={requestClose}
            disabled={busy}
            className="rounded-xl border border-[var(--border)] hover:bg-[var(--surface-3)] text-body px-4 py-2 disabled:opacity-50"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={() => void save()}
            disabled={busy}
            className="rounded-xl bg-action text-on-action hover:opacity-90 font-semibold text-body px-4 py-2 disabled:opacity-50"
          >
            {busy ? t('common.saving') : editing ? t('common.save') : t('common.create')}
          </button>
        </div>
      </div>
      {asking && (
        <UnsavedPrompt
          busy={busy}
          failed={!!err}
          onKeep={() => setAsking(false)}
          onDiscard={onClose}
          onSave={async () => {
            if (await save()) setAsking(false)
          }}
        />
      )}
    </div>
  )
}

// Upload modal — drag/drop or click to pick a .md (YAML frontmatter) or a
// .zip/.skill containing SKILL.md.
interface SkillUploadModalProps {
  isAdmin?: boolean
  onClose: () => void
  onSaved: () => void
  returnFocus?: () => Element | null | undefined
}

function SkillUploadModal({ isAdmin, onClose, onSaved, returnFocus }: SkillUploadModalProps) {
  const t = useT() as Translate
  const [scope, setScope] = useState('user')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useModalDialog(dialogRef, { onClose, returnFocus })

  const upload = async (file: File | null | undefined) => {
    if (!file || busy) return
    setBusy(true)
    setError('')
    try {
      const fd = new FormData()
      fd.append('file', file)
      fd.append('scope', scope)
      await postForm('/api/skills/upload', fd)
      onSaved()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-modal-nested grid place-items-center p-4">
      <div aria-hidden className="absolute inset-0 bg-scrim" onClick={onClose} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative w-full max-w-xl rounded-2xl border border-[var(--border)] bg-[var(--surface)] shadow-modal animate-fade-in p-5 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 id={titleId} className="font-bold text-heading">{t('skills.uploadTitle')}</h3>
          <button type="button" onClick={onClose} aria-label={t('common.close')} className="grid place-items-center w-9 h-9 rounded-lg hover:bg-[var(--surface-3)] text-[var(--muted)]">
            <Icon.Close size={18} />
          </button>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            upload(e.dataTransfer.files?.[0])
          }}
          role="button"
          tabIndex={0}
          aria-label={t('skills.dropzone')}
          onClick={() => inputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              inputRef.current?.click()
            }
          }}
          className={`rounded-xl border-2 border-dashed cursor-pointer grid place-items-center py-12 transition ${
            dragging ? 'border-[var(--accent)] bg-[var(--accent-soft)]' : 'border-[var(--border)] hover:bg-[var(--surface-2)]'
          }`}
        >
          <input
            ref={inputRef}
            type="file"
            accept=".md,.markdown,.txt,.zip,.skill"
            className="hidden"
            onChange={(e) => upload(e.target.files?.[0])}
          />
          <Icon.Upload size={26} className="text-[var(--muted)]" />
          <div className="text-body text-[var(--muted)] mt-2">
            {busy ? t('skills.uploading') : t('skills.dropzone')}
          </div>
        </div>

        <div className="text-label text-[var(--faint)] space-y-1">
          <div className="font-medium text-[var(--muted)]">{t('skills.fileRequirements')}</div>
          <ul className="list-disc pl-5 space-y-0.5">
            <li>{t('skills.fileReqMd')}</li>
            <li>{t('skills.fileReqZip')}</li>
          </ul>
        </div>

        {isAdmin && (
          <select
            value={scope}
            aria-label={t('skills.fieldScope')}
            onChange={(e) => setScope(e.target.value)}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-body focus:border-[var(--accent)]"
          >
            <option value="user">{t('skills.scopeUser')}</option>
            <option value="global">{t('skills.scopeGlobal')}</option>
          </select>
        )}

        {error && (
          <p role="alert" className="text-label text-[var(--danger)]">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}

// label above the control; wrapping makes the association implicit
interface FieldProps {
  label: string
  hint?: string
  error?: string
  children?: ReactNode
}

function Field({ label, hint, error, children }: FieldProps) {
  return (
    <label className="block">
      <span className="block text-body font-medium">{label}</span>
      {hint && <span className="block text-caption text-[var(--muted)] mb-1 mt-0.5">{hint}</span>}
      {!hint && <span className="block mb-1" />}
      {children}
      {error && <span className="block mt-1 text-caption text-[var(--danger)]">{error}</span>}
    </label>
  )
}
