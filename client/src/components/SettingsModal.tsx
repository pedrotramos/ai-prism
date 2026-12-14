import { useState, useEffect, useId, useRef } from 'react'
import type { ComponentProps } from 'react'
import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { useModalDialog } from '../lib/useModalDialog.ts'
import { SettingsUnsavedContext } from '../lib/settingsUnsaved.tsx'
import type { UnsavedHandle } from '../lib/settingsUnsaved.tsx'
import { settingsGroups, resolveSettingsTab, mobileArea, MOBILE_AREAS } from '../lib/settingsNav.ts'
import DeckTemplatesSettings from './DeckTemplatesSettings.tsx'
import AdminSettings from './AdminSettings.tsx'
import ModelsAdminTab from './ModelsAdminTab.tsx'
import ToolsAdminTab from './ToolsAdminTab.tsx'
import McpConnectionsTab from './McpConnectionsTab.tsx'
import McpCatalogAdminTab from './McpCatalogAdminTab.tsx'
import SkillsTab from './SkillsTab.tsx'
import PersonalTab from './PersonalTab.tsx'
import PreferencesDefaults from './PreferencesDefaults.tsx'
import type { PreferencesDefaultsProps } from './PreferencesDefaults.tsx'
import AdminAgentsTab from './agents/AdminAgentsTab.tsx'
import AdminAgentSharesPanel from './agents/AdminAgentSharesPanel.tsx'
import AdminAgentCatalogPanel from './agents/AdminAgentCatalogPanel.tsx'
import BrandingAdminTab from './BrandingAdminTab.tsx'

const TAB_ICONS: Partial<Record<string, typeof Icon.User>> = {
  personal: Icon.User,
  mcp: Icon.Plug,
  skills: Icon.SkillGlyph,
  templates: Icon.Presentation,
  branding: Icon.Palette,
  models: Icon.Wrench,
  tools: Icon.Toolbox,
  admins: Icon.Users,
  agents: Icon.Bot,
}

// Tone & prompt: part of Preferences (it used to be its own tab).
interface ToneSectionProps {
  systemPrompt: string
  setSystemPrompt: (value: string) => void
}

function ToneSection({ systemPrompt, setSystemPrompt }: ToneSectionProps) {
  const t = useT()
  const promptId = useId()
  const PERSONAS = [
    { emoji: '🤖', name: t('settings.persona.default.name'), prompt: '' },
    { emoji: '🎯', name: t('settings.persona.concise.name'), prompt: t('settings.persona.concise.prompt') },
    { emoji: '👔', name: t('settings.persona.executive.name'), prompt: t('settings.persona.executive.prompt') },
    { emoji: '🧑‍💻', name: t('settings.persona.engineer.name'), prompt: t('settings.persona.engineer.prompt') },
    { emoji: '📊', name: t('settings.persona.analyst.name'), prompt: t('settings.persona.analyst.prompt') },
    { emoji: '🎓', name: t('settings.persona.teacher.name'), prompt: t('settings.persona.teacher.prompt') },
  ]
  return (
    <section className="space-y-4" aria-labelledby={`${promptId}-title`}>
      <div>
        <h3 id={`${promptId}-title`} className="text-title font-semibold">
          {t('settings.tone.title')}
        </h3>
        <p className="text-label text-[var(--muted)] mt-0.5">{t('settings.tone.hint')}</p>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-3">
          {PERSONAS.map((p) => {
            const active = (systemPrompt || '') === p.prompt
            return (
              <button
                type="button"
                key={p.name}
                aria-pressed={active}
                onClick={() => setSystemPrompt(p.prompt)}
                className={`rounded-card border p-2.5 text-center transition duration-fast ${
                  active
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                    : 'border-[var(--border)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <div className="text-heading" aria-hidden>
                  {p.emoji}
                </div>
                <div className="text-caption mt-1 font-medium">{p.name}</div>
              </button>
            )
          })}
        </div>
      </div>

      <div>
        <label htmlFor={promptId} className="block text-label font-medium text-[var(--muted)] mb-1">
          {t('settings.systemPrompt.label')}
        </label>
        <textarea
          id={promptId}
          value={systemPrompt}
          onChange={(e) => setSystemPrompt(e.target.value)}
          rows={6}
          placeholder={t('settings.systemPrompt.placeholder')}
          className="w-full rounded-card border border-[var(--border)] bg-[var(--surface-2)] p-3 text-body focus:border-[var(--accent)] resize-none placeholder:text-[var(--faint)]"
        />
      </div>
    </section>
  )
}

// "You have unsaved changes": save, discard or keep editing. Escape = keep editing.
function UnsavedPrompt({
  busy,
  failed,
  onSave,
  onDiscard,
  onKeep,
}: {
  busy: boolean
  failed: boolean
  onSave: () => void
  onDiscard: () => void
  onKeep: () => void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useModalDialog(ref, { onClose: onKeep })
  const btn = 'rounded-control min-h-10 max-md:min-h-11 px-4 text-body font-semibold'
  return (
    <div className="absolute inset-0 z-10 grid place-items-center p-4 bg-scrim">
      <div
        ref={ref}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="w-full max-w-md rounded-panel border border-[var(--border)] bg-raised shadow-modal p-5 space-y-3"
      >
        <h3 id={titleId} className="text-title font-semibold">
          {t('settings.unsaved.promptTitle')}
        </h3>
        <p className="text-body text-[var(--muted)]">{t('settings.unsaved.promptBody')}</p>
        {failed && (
          <p role="alert" className="text-label text-[var(--danger)]">
            {t('settings.unsaved.saveFailed')}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button type="button" onClick={onKeep} className={`${btn} border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-[var(--text)]`}>
            {t('settings.unsaved.keepEditing')}
          </button>
          <button type="button" onClick={onDiscard} disabled={busy} className={`${btn} border border-[var(--border)] text-[var(--danger)] hover:bg-[var(--surface-3)] disabled:opacity-50`}>
            {t('settings.unsaved.discard')}
          </button>
          <button type="button" onClick={onSave} disabled={busy} className={`${btn} bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110 disabled:opacity-50`}>
            {busy ? t('common.saving') : t('settings.unsaved.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

interface SettingsModalProps {
  open: boolean
  onClose: () => void
  initialTab?: string | null
  systemPrompt: string
  setSystemPrompt: (value: string) => void
  isAdmin?: boolean
  /** scheduled agents are on for this deployment (GET /api/agents/status): the admin Agents tab exists only then */
  agentsEnabled?: boolean
  /** the admin changed the agents setting: the shell re-reads the status */
  onAgentsChanged?: () => void
  onModelsChanged?: ComponentProps<typeof ModelsAdminTab>['onModelsChanged']
  onCreateWithClaude?: ComponentProps<typeof SkillsTab>['onCreateWithClaude']
  personal: Omit<ComponentProps<typeof PersonalTab>, 'children'>
  /** Preferences → defaults for new chats and read-aloud (the model and tool policy come from the shell) */
  defaults?: PreferencesDefaultsProps
}

export default function SettingsModal(props: SettingsModalProps) {
  if (!props.open) return null
  return <SettingsDialog {...props} />
}

// Mounted only while open, so the focus trap captures the opener on mount and
// gives focus back to it on unmount (Escape, the close button, Done, scrim).
function SettingsDialog({
  open,
  onClose,
  initialTab,
  systemPrompt,
  setSystemPrompt,
  isAdmin = false,
  agentsEnabled = false,
  onAgentsChanged,
  onModelsChanged,
  onCreateWithClaude,
  personal,
  defaults,
}: SettingsModalProps) {
  const t = useT()
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState(() => resolveSettingsTab(initialTab as string, isAdmin, agentsEnabled))
  const [area, setArea] = useState(() => mobileArea(resolveSettingsTab(initialTab as string, isAdmin, agentsEnabled)))

  // a new target while open (e.g. "connect an MCP" from the tool picker), or
  // the admin flag arriving after the first paint
  useEffect(() => {
    if (!initialTab) return
    const next = resolveSettingsTab(initialTab as string, isAdmin, agentsEnabled)
    setTab(next)
    setArea(mobileArea(next))
  }, [initialTab, isAdmin, agentsEnabled])

  // unsaved edits reported by the open tab (settingsUnsaved.tsx); anything that
  // would drop them goes through `guarded`, which asks save / discard / keep editing
  const [unsaved, setUnsaved] = useState<UnsavedHandle | null>(null)
  const [pending, setPending] = useState<{ then: () => void } | null>(null)
  const [saveBusy, setSaveBusy] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const guarded = (then: () => void) => {
    if (!unsaved) return then()
    setSaveFailed(false)
    setPending({ then })
  }
  const requestClose = () => guarded(onClose)
  const saveFromBar = async (): Promise<boolean> => {
    if (!unsaved || saveBusy) return false
    setSaveBusy(true)
    setSaveFailed(false)
    try {
      const ok = await unsaved.save()
      if (!ok) setSaveFailed(true)
      return ok
    } catch {
      setSaveFailed(true)
      return false
    } finally {
      setSaveBusy(false)
    }
  }

  useModalDialog(dialogRef, {
    onClose: requestClose,
    initialFocus: (el) => [...el.querySelectorAll<HTMLElement>('[aria-current="page"]')].find((n) => n.getClientRects().length > 0),
  })

  const groups = settingsGroups({ isAdmin, agents: agentsEnabled })
  const select = (id: string) => {
    if (id === tab) return
    guarded(() => {
      setTab(id)
      setArea(mobileArea(id))
    })
  }
  const pickArea = (id: string) => {
    const first = groups.flatMap((g) => g.tabs).find((x) => mobileArea(x.id) === id)
    guarded(() => {
      setArea(id)
      if (first && mobileArea(tab) !== id) setTab(first.id)
    })
  }
  const currentLabel = groups.flatMap((g) => g.tabs).find((x) => x.id === tab)?.labelKey
  const visibleAreas = MOBILE_AREAS.filter((a) => groups.some((g) => a.groups.includes(g.id)))

  const scrollToCatalog = () => {
    const el = dialogRef.current?.querySelector<HTMLElement>('#settings-mcp-catalog')
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    el?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true })
  }

  return (
    <SettingsUnsavedContext.Provider value={setUnsaved}>
    <div className="fixed inset-0 z-modal grid place-items-center p-2 md:p-4">
      <div aria-hidden className="absolute inset-0 bg-scrim" onClick={requestClose} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative w-full max-w-[1080px] h-[90vh] md:h-[min(740px,85vh)] rounded-panel border border-[var(--border)] bg-raised shadow-modal animate-fade-in flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between px-4 md:px-5 h-14 border-b border-[var(--border)] shrink-0">
          <h2 id={titleId} className="text-title font-bold flex items-center gap-2">
            <Icon.Settings size={18} /> {t('settings.title')}
          </h2>
          <button
            type="button"
            onClick={requestClose}
            aria-label={t('settings.close')}
            title={t('settings.close')}
            className="grid place-items-center w-11 h-11 -mr-2 rounded-control hover:bg-[var(--surface-3)] text-[var(--muted)]"
          >
            <Icon.Close size={18} />
          </button>
        </div>

        <div className="flex flex-col md:flex-row flex-1 min-h-0">
          <div className="shrink-0 md:w-60 border-b md:border-b-0 md:border-r border-[var(--border)] bg-sunk md:overflow-y-auto">
            {/* mobile level 1: which area */}
            <div role="group" aria-label={t('settings.areaLabel')} className="md:hidden flex gap-1 px-3 pt-2">
              {visibleAreas.map((a) => (
                <button
                  type="button"
                  key={a.id}
                  aria-pressed={area === a.id}
                  onClick={() => pickArea(a.id)}
                  className={`flex-1 min-h-11 rounded-control text-body font-semibold transition duration-fast ${
                    area === a.id
                      ? 'bg-[var(--surface)] text-[var(--text)] shadow-raised'
                      : 'text-[var(--muted)] hover:bg-[var(--surface-3)]'
                  }`}
                >
                  {t(a.labelKey)}
                </button>
              ))}
            </div>

            {/* level 2 (mobile: horizontal scroller with an edge fade) / the rail (md+) */}
            <nav
              aria-label={t('settings.sectionsLabel')}
              className="flex md:block gap-1 px-3 md:px-2 py-2 overflow-x-auto md:overflow-visible [mask-image:linear-gradient(to_right,transparent,black_12px,black_calc(100%-12px),transparent)] md:[mask-image:none]"
            >
              {groups.map((g) => {
                return (
                  <div
                    key={g.id}
                    role="group"
                    aria-labelledby={`${titleId}-g-${g.id}`}
                    className="flex md:block gap-1 shrink-0 md:mb-3"
                  >
                    <div
                      id={`${titleId}-g-${g.id}`}
                      className="hidden md:flex items-center gap-1.5 px-3 pt-1 pb-1 text-caption font-semibold uppercase tracking-wide text-[var(--muted)]"
                    >
                      {g.admin && <Icon.Shield size={12} className="shrink-0" />}
                      {t(g.labelKey)}
                    </div>
                    {g.tabs.map((tabItem) => {
                      const TabIcon = TAB_ICONS[tabItem.id]
                      const active = tab === tabItem.id
                      const inArea = mobileArea(tabItem.id) === area
                      return (
                        <button
                          type="button"
                          key={tabItem.id}
                          aria-current={active ? 'page' : undefined}
                          onClick={() => select(tabItem.id)}
                          className={`${inArea ? '' : 'max-md:hidden'} shrink-0 md:w-full flex items-center gap-2.5 px-3 min-h-11 md:min-h-9 rounded-control text-body text-left transition duration-fast md:mb-0.5 whitespace-nowrap ${
                            active
                              ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-semibold'
                              : 'text-[var(--muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]'
                          }`}
                        >
                          {TabIcon && <TabIcon size={16} className="shrink-0" />}
                          <span className="md:flex-1 md:truncate">{t(tabItem.labelKey)}</span>
                        </button>
                      )
                    })}
                  </div>
                )
              })}
            </nav>
          </div>

          {/* the scroll container is focusable so keyboard users can scroll it */}
          <div
            role="region"
            aria-label={currentLabel ? t(currentLabel) : undefined}
            tabIndex={0}
            className="flex-1 min-w-0 p-4 md:p-5 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
          >
            {tab === 'personal' && (
              <PersonalTab {...personal}>
                <div className="space-y-6">
                  <ToneSection systemPrompt={systemPrompt} setSystemPrompt={setSystemPrompt} />
                  {defaults && (
                    <div className="border-t border-[var(--border)] pt-6">
                      <PreferencesDefaults {...defaults} />
                    </div>
                  )}
                </div>
              </PersonalTab>
            )}
            {tab === 'skills' && (
              <SkillsTab open={open} isAdmin={isAdmin} onCreateWithClaude={onCreateWithClaude} />
            )}
            {tab === 'templates' && <DeckTemplatesSettings open={open} isAdmin={isAdmin} />}
            {tab === 'mcp' && <McpConnectionsTab open={open} />}
            {tab === 'branding' && isAdmin && <BrandingAdminTab open={open} />}
            {tab === 'models' && isAdmin && <ModelsAdminTab open={open} onModelsChanged={onModelsChanged} />}
            {tab === 'tools' && isAdmin && (
              <div className="space-y-8">
                <ToolsAdminTab open={open} onManageMcpCatalog={scrollToCatalog} />
                <div id="settings-mcp-catalog" className="border-t border-[var(--border)] pt-6 scroll-mt-4">
                  <McpCatalogAdminTab open={open} />
                </div>
                {/* A2A agents (agents-t10): independent of the scheduled-agents flag, so it lives with the other tool catalogs */}
                <div id="settings-a2a-agents" className="border-t border-[var(--border)] pt-6 scroll-mt-4">
                  <AdminAgentCatalogPanel open={open} />
                </div>
              </div>
            )}
            {tab === 'admins' && isAdmin && <AdminSettings open={open} />}
            {tab === 'agents' && isAdmin && (
              <div className="space-y-8">
                {/* the Studio share queue (agents-t8) is always here, so the tab is never blank; the scheduled-agents panel below stays behind its flag */}
                <AdminAgentSharesPanel open={open} />
                {agentsEnabled && <AdminAgentsTab open={open} onSettingsChanged={onAgentsChanged} />}
              </div>
            )}
          </div>
        </div>

        <div className="px-4 md:px-5 py-3 border-t border-[var(--border)] flex flex-wrap items-center justify-end gap-2 shrink-0">
          {unsaved && (
            <div
              role="group"
              aria-label={t('settings.unsaved.label')}
              data-testid="settings-unsaved-bar"
              className="mr-auto flex flex-wrap items-center gap-2"
            >
              <span className="inline-flex items-center gap-2 text-label font-medium text-[var(--text)]" aria-live="polite">
                <span aria-hidden className="w-2 h-2 rounded-pill bg-[var(--accent)]" />
                {t('settings.unsaved.message')}
              </span>
              {saveFailed && !pending && (
                <span role="alert" className="text-label text-[var(--danger)]">
                  {t('settings.unsaved.saveFailed')}
                </span>
              )}
              <button
                type="button"
                onClick={() => unsaved.discard()}
                disabled={saveBusy}
                className="rounded-control min-h-10 max-md:min-h-11 px-3.5 border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-label font-medium text-[var(--text)] disabled:opacity-50"
              >
                {t('settings.unsaved.discard')}
              </button>
              <button
                type="button"
                onClick={() => void saveFromBar()}
                disabled={saveBusy}
                className="rounded-control min-h-10 max-md:min-h-11 px-4 bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110 disabled:opacity-50 font-semibold text-body"
              >
                {saveBusy ? t('common.saving') : t('settings.unsaved.save')}
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={requestClose}
            className="rounded-card bg-action text-on-action hover:opacity-90 font-semibold text-body px-5 min-h-10 max-md:min-h-11"
          >
            {t('common.done')}
          </button>
        </div>
        {pending && (
          <UnsavedPrompt
            busy={saveBusy}
            failed={saveFailed}
            onKeep={() => setPending(null)}
            onDiscard={() => {
              const next = pending.then
              unsaved?.discard()
              setPending(null)
              next()
            }}
            onSave={async () => {
              if (await saveFromBar()) {
                const next = pending.then
                setPending(null)
                next()
              }
            }}
          />
        )}
      </div>
    </div>
    </SettingsUnsavedContext.Provider>
  )
}
