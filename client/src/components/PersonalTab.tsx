import { useId, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'
import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { useBranding } from '../lib/branding.tsx'
import { deriveThemeVars } from '../../../shared/branding.ts'
import { putJSON } from '../api.ts'
import { parseThemeTokens } from '../lib/themePreview.ts'
import tokensCss from '../styles/tokens.css?raw'
import { Switch } from './SettingsControls.tsx'
import { ProviderMark } from './ProviderMark.tsx'
import MemorySection from './MemorySection.tsx'
import SchedulesRow from './schedules/SchedulesRow.tsx'
import { setShowConfidence, useShowConfidence } from '../lib/preferences.ts'
import { useTour } from './tour/TourProvider.tsx'

// useT()/useI18n() come from i18n.jsx (untyped JS), which infers a one-argument `t`.
type Translate = (key: string, vars?: Record<string, unknown>) => string

// Personal preferences: appearance, UI/response language, notifications and
// (as children) tone & prompt; the image model sits under Advanced with the
// org default marked Recommended. All persisted in localStorage by App (this
// tab is a pure controlled view over the props), so it applies live.

const THEME_COLORS = parseThemeTokens(tokensCss)

// Miniature app drawn in each theme card, coloured from tokens.css so the
// choice previews the real surfaces. SVG attributes, not inline styles.
type ThemeColors = ReturnType<typeof parseThemeTokens>['light']

function MiniApp({ c, x = 0, w = 120 }: { c: ThemeColors; x?: number; w?: number }) {
  return (
    <g>
      <rect x={x} y="0" width={w} height="60" fill={c.bg} />
      <rect x={x} y="0" width="11" height="60" fill={c.rail} />
      <rect x={x + 3.5} y="4" width="4" height="4" rx="2" fill={c.line} />
      <rect x={x + 2.5} y="12" width="6" height="2.5" rx="1" fill={c.line} />
      <rect x={x + 2.5} y="17" width="6" height="2.5" rx="1" fill={c.line} />
      <rect x={x + 16} y="7" width={(w - 22) * 0.6} height="3" rx="1.5" fill={c.line} />
      <rect x={x + w - 6 - 7 - 4 - (w - 22) * 0.5} y="15" width={(w - 22) * 0.5} height="7" rx="3.5" fill={c.bubble} />
      <circle cx={x + w - 9.5} cy="18.5" r="3.5" fill={c.accent} />
    </g>
  )
}

function ThemePreview({ mode, lightAccent, darkAccent }: { mode: string; lightAccent?: string; darkAccent?: string }) {
  const light = lightAccent ? { ...THEME_COLORS.light, accent: lightAccent } : THEME_COLORS.light
  const dark = darkAccent ? { ...THEME_COLORS.dark, accent: darkAccent } : THEME_COLORS.dark
  return (
    <svg viewBox="0 0 120 60" preserveAspectRatio="none" aria-hidden className="block w-full h-20 rounded-control border border-[var(--border)]">
      {mode === 'system' ? (
        <>
          <MiniApp c={light} x={0} w={60} />
          <MiniApp c={dark} x={60} w={60} />
        </>
      ) : (
        <MiniApp c={mode === 'light' ? light : dark} />
      )}
    </svg>
  )
}

// label above the control, hint below the label (Jakob: the familiar form layout)
interface SelectOption {
  id: string
  label: string
}

interface SelectFieldProps {
  icon?: ComponentType<{ size?: number; className?: string }>
  /** the provider mark of the selected option, drawn at the select's leading edge */
  mark?: ReactNode
  label: string
  hint?: string
  value: string
  onChange: (value: string) => void
  options: SelectOption[]
}

function SelectField({ icon: IconCmp, mark, label, hint, value, onChange, options }: SelectFieldProps) {
  const id = useId()
  return (
    <div className="py-3">
      <label htmlFor={id} className="flex items-center gap-2 text-body font-medium">
        {IconCmp && <IconCmp size={16} className="text-[var(--muted)] shrink-0" />}
        {label}
      </label>
      {hint && (
        <p id={`${id}-hint`} className="text-label text-[var(--muted)] mt-0.5">
          {hint}
        </p>
      )}
      <div className="relative mt-2 w-full sm:w-72">
        {mark && <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted)]">{mark}</span>}
        <select
          id={id}
          value={value}
          aria-describedby={hint ? `${id}-hint` : undefined}
          onChange={(e) => onChange(e.target.value)}
          className={`w-full min-h-10 max-md:min-h-11 rounded-control border border-[var(--border)] bg-[var(--surface-2)] pr-3 text-body focus:border-[var(--accent)] ${mark ? 'pl-9' : 'pl-3'}`}
        >
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  )
}

interface ImageModel {
  id: string
  label: string
  provider?: string | null
}

interface PersonalTabProps {
  theme: string
  setTheme: (theme: string) => void
  uiLang: string
  setUiLang: (lang: string) => void
  responseLang: string
  setResponseLang: (lang: string) => void
  notify: boolean
  setNotify: (on: boolean) => void
  imageModel: string
  setImageModel: (id: string) => void
  imageModels?: ImageModel[]
  imageModelDefaultId?: string | null
  children?: ReactNode
}

export default function PersonalTab({
  theme,
  setTheme,
  uiLang,
  setUiLang,
  responseLang,
  setResponseLang,
  notify,
  setNotify,
  imageModel,
  setImageModel,
  imageModels = [],
  imageModelDefaultId = null,
  children,
}: PersonalTabProps) {
  const t = useT() as Translate
  const { branding } = useBranding()
  const lightAccent = branding.enabled ? deriveThemeVars(branding, 'light').vars['--accent-strong'] : undefined
  const darkAccent = branding.enabled ? deriveThemeVars(branding, 'dark').vars['--accent-strong'] : undefined
  const notifyId = useId()
  const confidenceId = useId()
  const showConfidence = useShowConfidence()
  const appearanceId = useId()
  const [notifHint, setNotifHint] = useState('')

  // Persist the choice server-side so it follows the user across devices
  // (mirrors the deck template selection), while setImageModel keeps
  // localStorage + the live turn payload in sync.
  const onChangeImageModel = (id: string) => {
    setImageModel(id)
    if (id) putJSON('/api/image-models/selected', { modelId: id }).catch(() => {})
  }
  // No opaque "Default" entry: the picker lists the real models, the org
  // default is pre-selected and labelled Recommended.
  const IMAGE_MODEL_OPTIONS = imageModels.map((m) => ({
    id: m.id,
    label: m.id === imageModelDefaultId ? t('settings.recommendedOption', { name: m.label }) : m.label,
  }))
  const selectedImageModel = imageModel || imageModelDefaultId || ''

  const tour = useTour()
  const tourId = useId()

  const THEMES = [
    { id: 'system', label: t('personal.theme.system') },
    { id: 'light', label: t('personal.theme.light') },
    { id: 'dark', label: t('personal.theme.dark') },
  ]

  const UI_LANGS = [
    { id: 'auto', label: t('personal.uiLang.auto') },
    { id: 'pt-BR', label: 'Português' },
    { id: 'en', label: 'English' },
    { id: 'es', label: 'Español' },
  ]

  const RESPONSE_LANGS = [
    { id: 'auto', label: t('personal.responseLang.auto') },
    { id: 'pt', label: 'Português' },
    { id: 'en', label: 'English' },
    { id: 'es', label: 'Español' },
  ]

  // Turning notifications on requires the browser permission — request it on
  // enable and only flip the pref if granted (denied → explain, don't silently
  // enable a setting that can never fire).
  const toggleNotify = async () => {
    if (notify) {
      setNotify(false)
      setNotifHint('')
      return
    }
    if (typeof Notification === 'undefined') {
      setNotifHint(t('personal.notify.unsupported'))
      return
    }
    if (Notification.permission === 'granted') {
      setNotify(true)
      setNotifHint('')
      return
    }
    if (Notification.permission === 'denied') {
      setNotifHint(t('personal.notify.blocked'))
      return
    }
    const perm = await Notification.requestPermission()
    if (perm === 'granted') {
      setNotify(true)
      setNotifHint('')
    } else {
      setNotifHint(t('personal.notify.denied'))
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-title font-semibold flex items-center gap-2">
          <Icon.User size={16} /> {t('personal.title')}
        </h3>
        <p className="text-label text-[var(--muted)] mt-0.5">{t('personal.intro')}</p>
      </div>

      {/* Appearance */}
      <div role="group" aria-labelledby={appearanceId}>
        <div id={appearanceId} className="text-body font-medium mb-2">
          {t('personal.appearance')}
        </div>
        <div className="grid grid-cols-3 gap-2.5">
          {THEMES.map((th) => {
            const active = theme === th.id
            return (
              <button
                type="button"
                key={th.id}
                aria-pressed={active}
                onClick={() => setTheme(th.id)}
                className={`rounded-card border p-2 text-left transition duration-fast ${
                  active
                    ? 'border-[var(--accent)] ring-1 ring-[var(--accent)]'
                    : 'border-[var(--border)] hover:bg-[var(--surface-2)]'
                }`}
              >
                <ThemePreview mode={th.id} lightAccent={lightAccent} darkAccent={darkAccent} />
                <div className="mt-1.5 flex items-center gap-1.5 text-label font-medium px-0.5">
                  {active && <Icon.Check size={13} className="text-[var(--accent)]" />}
                  {th.label}
                </div>
              </button>
            )
          })}
        </div>
      </div>

      <div className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
        <SelectField
          icon={Icon.Languages}
          label={t('personal.uiLangRow.title')}
          hint={t('personal.uiLangRow.hint')}
          value={uiLang}
          onChange={setUiLang}
          options={UI_LANGS}
        />
        <SelectField
          icon={Icon.Sparkle}
          label={t('personal.responseLangRow.title')}
          hint={t('personal.responseLangRow.hint')}
          value={responseLang}
          onChange={setResponseLang}
          options={RESPONSE_LANGS}
        />
        <div className="py-3 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div id={notifyId} className="flex items-center gap-2 text-body font-medium">
              <Icon.Bell size={16} className="text-[var(--muted)] shrink-0" />
              {t('personal.notifyRow.title')}
            </div>
            <p id={`${notifyId}-hint`} role={notifHint ? 'status' : undefined} className="text-label text-[var(--muted)] mt-0.5">
              {notifHint || t('personal.notifyRow.hint')}
            </p>
          </div>
          <Switch checked={notify} onChange={toggleNotify} labelledBy={notifyId} describedBy={`${notifyId}-hint`} />
        </div>
        <div className="py-3 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div id={confidenceId} className="flex items-center gap-2 text-body font-medium">
              <Icon.Gauge size={16} className="text-[var(--muted)] shrink-0" />
              {t('personal.confidenceRow.title')}
            </div>
            <p id={`${confidenceId}-hint`} className="text-label text-[var(--muted)] mt-0.5">
              {t('personal.confidenceRow.hint')}
            </p>
          </div>
          <Switch checked={showConfidence} onChange={() => void setShowConfidence(!showConfidence)} labelledBy={confidenceId} describedBy={`${confidenceId}-hint`} />
        </div>
        <SchedulesRow />
      </div>

      {/* the first-visit tour: redo it now, or skip it (and change your mind later) */}
      <div className="border-t border-[var(--border)] pt-6" data-testid="tour-settings">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="min-w-0">
            <div id={tourId} className="flex items-center gap-2 text-body font-medium">
              <Icon.Play size={16} className="text-[var(--muted)] shrink-0" />
              {t('tour.settings.title')}
            </div>
            <p id={`${tourId}-hint`} className="text-label text-[var(--muted)] mt-0.5">
              {t('tour.settings.hint')}
            </p>
            <p role="status" data-testid="tour-status" className="text-label text-[var(--muted)] mt-1">
              {tour.status ? t(`tour.settings.status.${tour.status}`) : ''}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={tour.skip}
              disabled={tour.status !== 'not_started'}
              aria-describedby={`${tourId}-hint`}
              className="min-h-10 max-md:min-h-11 px-3 rounded-control border border-[var(--border)] text-label font-medium hover:bg-[var(--surface-3)] disabled:opacity-50 disabled:hover:bg-transparent transition-colors duration-fast"
            >
              {t('tour.skip')}
            </button>
            <button
              type="button"
              onClick={tour.start}
              disabled={tour.status === null}
              aria-describedby={`${tourId}-hint`}
              className="min-h-10 max-md:min-h-11 px-3 rounded-control bg-action text-on-action text-label font-semibold hover:opacity-90 disabled:opacity-50"
            >
              {t('tour.settings.redo')}
            </button>
          </div>
        </div>
      </div>

      <div className="border-t border-[var(--border)] pt-6">
        <MemorySection />
      </div>

      {children && <div className="border-t border-[var(--border)] pt-6">{children}</div>}

      {imageModels.length > 0 && (
        <div className="border-t border-[var(--border)] pt-6">
          <SelectField
            icon={Icon.Image}
            mark={<ProviderMark model={imageModels.find((m) => m.id === selectedImageModel) ?? { id: selectedImageModel }} size={16} />}
            label={t('personal.imageModelRow.title')}
            hint={t('personal.imageModelRow.hint')}
            value={selectedImageModel}
            onChange={onChangeImageModel}
            options={IMAGE_MODEL_OPTIONS}
          />
        </div>
      )}
    </div>
  )
}
