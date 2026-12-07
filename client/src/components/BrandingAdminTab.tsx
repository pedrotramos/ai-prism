import { useEffect, useId, useMemo, useRef, useState } from 'react'
import * as Icon from './Icons.tsx'
import { useI18n, useT } from '../lib/i18n.tsx'
import { useBranding } from '../lib/branding.tsx'
import { collectBrandFolder, readLogoFileAsDataUrl } from '../lib/brandingFolder.ts'
import { del, postJSON, putJSON } from '../api.ts'
import { Disclosure, Switch } from './SettingsControls.tsx'
import {
  BRAND_PRESETS,
  CURATED_BRAND_FONTS,
  brandSidebarLabel,
  localizeAiWord,
  DEFAULT_BRANDING,
  deriveThemeVars,
  fontStackCss,
  normalizeBranding,
  normalizeHex,
  pickBrandLogo,
} from '../../../shared/branding.ts'
import type { BrandButtonRadius, BrandLogoField, BrandThemeMode, UiBranding } from '../../../shared/branding.ts'

// useT()/useI18n() come from i18n.jsx (untyped JS)
type Translate = (key: string, vars?: Record<string, unknown>) => string

interface LogoCandidate {
  id: string
  label: string
  dataUrl: string
  kind: 'logo' | 'icon' | 'favicon' | 'screenshot' | 'og'
  toneHint: 'light-bg' | 'dark-bg' | 'unknown'
  source: string
  score: number
}

interface ExtractResponse {
  branding: UiBranding
  candidates: LogoCandidate[]
  signals?: {
    siteName?: string
    colors?: { hex: string; score: number; sources: string[] }[]
    fonts?: { name: string; role: string }[]
  }
  rationale?: string
  usedLlm?: boolean
  modelUsed?: string | null
}

// `webkitdirectory` (folder picker) is declared in DeckTemplatesSettings, keep clean here
declare module 'react' {
  interface InputHTMLAttributes<T> {
    webkitdirectory?: string
  }
}

interface BrandingAdminTabProps {
  open: boolean
}

function MiniBrandPreview({
  draft,
  mode,
  onToggleMode,
  t,
}: {
  draft: UiBranding
  mode: 'light' | 'dark'
  onToggleMode: (m: 'light' | 'dark') => void
  t: Translate
}) {
  const effective = draft.enabled ? draft : { ...draft, enabled: true }
  const { vars, contrast } = useMemo(() => deriveThemeVars(effective, mode), [effective, mode])
  const isDark = mode === 'dark'

  /* data:start brand preview fallback tokens */
  const bg = vars['--bg'] || (isDark ? '#0B0D0F' : '#F7F8FA')
  const surface = vars['--surface'] || (isDark ? '#111418' : '#FFFFFF')
  const surface2 = vars['--surface-2'] || (isDark ? '#161A1F' : '#F1F3F5')
  const border = vars['--border'] || (isDark ? '#272D35' : '#E2E6EA')
  const text = vars['--text'] || (isDark ? '#E8EAED' : '#1A1F24')
  const muted = vars['--muted'] || (isDark ? '#98A2B3' : '#5C6670')
  const accent = vars['--accent'] || '#FF3621'
  const accentStrong = vars['--accent-strong'] || '#CC2C18'
  const accentSoft = vars['--accent-soft'] || 'rgba(255,54,33,0.12)'
  const onAccent = vars['--on-accent'] || '#FFFFFF'
  /* data:end */
  const radiusCta = vars['--radius-cta'] || '8px'
  const headingFont = fontStackCss(draft.headingFont)
  const bodyFont = fontStackCss(draft.bodyFont)

  const sidebarLogo = pickBrandLogo(effective, 'sidebar', mode)
  const heroLogo = pickBrandLogo(effective, 'hero', mode)
  const brandLabel = brandSidebarLabel({ ...draft, enabled: true }, Boolean(sidebarLogo), t('branding.aiWord')) || 'AI Prism'
  const showSidebarLabel = !draft.hideSidebarTitle || !sidebarLogo
  const welcomeTitle = draft.welcomeTitle || t('branding.preview.defaultGreeting')
  const welcomeSubtitle = draft.welcomeSubtitle || t('branding.preview.defaultSubtitle')

  return (
    <div className="rounded-card border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-label font-semibold text-[var(--text)]">{t('branding.preview.title')}</span>
          <span className="inline-flex items-center gap-1 rounded-badge bg-[var(--success-soft)] text-[var(--success)] px-2 py-0.5 text-caption font-medium">
            <Icon.Check size={11} />
            WCAG AA · {contrast.ctaRatio}:1
          </span>
        </div>
        <div className="inline-flex rounded-control border border-[var(--border)] bg-[var(--surface)] p-0.5">
          {(['light', 'dark'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => onToggleMode(m)}
              className={`px-2.5 py-1 rounded-badge text-caption font-medium transition duration-fast flex items-center gap-1 ${
                mode === m
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'text-[var(--muted)] hover:text-[var(--text)]'
              }`}
            >
              {m === 'light' ? <Icon.Sun size={12} /> : <Icon.Moon size={12} />}
              {m === 'light' ? t('personal.theme.light') : t('personal.theme.dark')}
            </button>
          ))}
        </div>
      </div>

      {/* Miniature interactive AI Prism preview */}
      {/* data:start brand preview canvas */}
      <div
        className="rounded-control overflow-hidden border flex h-56 select-none shadow-raised"
        style={{ background: bg, borderColor: border, color: text, fontFamily: bodyFont }}
      >
        {/* Mini Sidebar */}
        <div
          className="w-40 shrink-0 border-r flex flex-col p-2.5 gap-2"
          style={{ background: surface, borderColor: border }}
        >
          <div className="flex items-center gap-1.5 min-h-7 pb-1.5 border-b" style={{ borderColor: border }}>
            {sidebarLogo ? (
              <img src={sidebarLogo} alt="" className="h-5 max-w-[90px] w-auto object-contain" />
            ) : (
              <span className="w-5 h-5 rounded-md shrink-0 inline-block" style={{ background: accent }} />
            )}
            {showSidebarLabel && (
              <span className="text-caption font-bold truncate" style={{ fontFamily: headingFont }}>
                {brandLabel}
              </span>
            )}
          </div>
          <div
            className="h-7 px-2.5 flex items-center justify-center gap-1 text-caption font-semibold"
            style={{ background: accentStrong, color: onAccent, borderRadius: radiusCta }}
          >
            <Icon.Plus size={12} />
            <span className="truncate">{t('sidebar.newChat')}</span>
          </div>
          <div className="space-y-1 mt-1">
            <div className="h-2.5 w-24 rounded-sm opacity-45" style={{ background: muted }} />
            <div className="h-2.5 w-28 rounded-sm opacity-25" style={{ background: muted }} />
            <div className="h-2.5 w-20 rounded-sm opacity-25" style={{ background: muted }} />
          </div>
          <div className="flex-1" />
          {!draft.hidePoweredBy && (
            <div className="flex items-center gap-1 text-caption truncate" style={{ color: muted }}>
              <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: accent }} />
              <span className="truncate">{draft.poweredByText || t('sidebar.poweredBy')}</span>
            </div>
          )}
        </div>

        {/* Mini Welcome canvas */}
        <div className="flex-1 flex flex-col items-center justify-center p-4 text-center min-w-0">
          {heroLogo ? (
            <img src={heroLogo} alt="" className="max-h-10 max-w-[140px] w-auto object-contain mb-2" />
          ) : (
            <div className="w-8 h-8 rounded-lg mb-2 grid place-items-center" style={{ background: accentSoft, color: accent }}>
              <Icon.Sparkle size={16} />
            </div>
          )}
          <div
            className={`text-title leading-tight max-w-[260px] truncate ${draft.welcomeTitleItalic ? 'italic font-semibold' : 'font-extrabold'}`}
            style={{ fontFamily: headingFont }}
          >
            {welcomeTitle}
          </div>
          <div className="text-caption mt-1 max-w-[260px] line-clamp-2" style={{ color: muted }}>
            {welcomeSubtitle}
          </div>
          <div
            className="mt-3 w-full max-w-[240px] rounded-control border px-2.5 py-1.5 flex items-center justify-between text-caption"
            style={{ background: surface2, borderColor: border, color: muted }}
          >
            <span className="truncate">{t('branding.preview.composerPlaceholder')}</span>
            <span
              className="w-5 h-5 grid place-items-center shrink-0"
              style={{ background: accentStrong, color: onAccent, borderRadius: radiusCta }}
            >
              <Icon.Send size={10} />
            </span>
          </div>
        </div>
      </div>
      {/* data:end */}
    </div>
  )
}

function LogoSlotCard({
  label,
  hint,
  value,
  darkBg = false,
  onUpload,
  onClear,
  t,
}: {
  label: string
  hint: string
  value: string | null
  darkBg?: boolean
  onUpload: (file: File) => void
  onClear: () => void
  t: Translate
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <div className="rounded-control border border-[var(--border)] bg-[var(--surface)] p-2.5 flex flex-col gap-2">
      <div className="min-w-0">
        <div className="text-label font-medium text-[var(--text)] truncate">{label}</div>
        <div className="text-caption text-[var(--faint)] truncate">{hint}</div>
      </div>
      <div
        className={`h-14 rounded-badge border border-dashed border-[var(--border)] grid place-items-center px-2 overflow-hidden ${
          /* data: logo contrast backdrop */ darkBg ? 'bg-[#111418]' : 'bg-[#F7F8FA]'
        }`}
      >
        {value ? (
          <img src={value} alt={label} className="max-h-11 max-w-full object-contain" />
        ) : (
          <span className="text-caption text-[var(--faint)]">{t('branding.logos.empty')}</span>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex-1 min-h-8 px-2 rounded-control border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-caption font-medium text-[var(--text)] inline-flex items-center justify-center gap-1 transition duration-fast"
        >
          <Icon.Upload size={12} />
          {value ? t('branding.logos.replace') : t('branding.logos.upload')}
        </button>
        {value && (
          <button
            type="button"
            onClick={onClear}
            title={t('branding.logos.clear')}
            aria-label={t('branding.logos.clear')}
            className="w-8 h-8 grid place-items-center rounded-control border border-[var(--border)] text-[var(--muted)] hover:text-[var(--danger)] hover:bg-[var(--surface-3)] transition duration-fast"
          >
            <Icon.Trash size={13} />
          </button>
        )}
        <input
          ref={inputRef}
          type="file"
          accept="image/svg+xml,image/png,image/jpeg,image/webp,image/gif,image/x-icon,.ico,.svg"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) onUpload(f)
            e.target.value = ''
          }}
        />
      </div>
    </div>
  )
}

export default function BrandingAdminTab({ open }: BrandingAdminTabProps) {
  const t = useT() as Translate
  const { lang } = useI18n() as { lang?: string }
  const { savedBranding, setPreviewBranding, applySavedBranding, resolvedTheme } = useBranding()

  const [draft, setDraft] = useState<UiBranding>(() => savedBranding)
  const [livePreview, setLivePreview] = useState(true)
  const [previewMode, setPreviewMode] = useState<'light' | 'dark'>(() =>
    savedBranding.enabled && savedBranding.defaultTheme !== 'system' ? savedBranding.defaultTheme : resolvedTheme,
  )

  // AI Branding Agent state
  const [agentMode, setAgentMode] = useState<'url' | 'folder'>('url')
  const [siteUrl, setSiteUrl] = useState(savedBranding.sourceUrl || '')
  const [agentBusy, setAgentBusy] = useState(false)
  const [agentStatus, setAgentStatus] = useState('')
  const [agentError, setAgentError] = useState('')
  const [agentResult, setAgentResult] = useState<ExtractResponse | null>(null)
  const [dragActive, setDragActive] = useState(false)

  // Save / reset state
  const [saving, setSaving] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  const folderInputRef = useRef<HTMLInputElement>(null)
  const filesInputRef = useRef<HTMLInputElement>(null)
  const jsonImportRef = useRef<HTMLInputElement>(null)
  const urlInputId = useId()

  // Sync draft when dialog opens
  useEffect(() => {
    if (!open) return
    setDraft(savedBranding)
    if (savedBranding.sourceUrl) setSiteUrl(savedBranding.sourceUrl)
    setPreviewMode(
      savedBranding.enabled && savedBranding.defaultTheme !== 'system' ? savedBranding.defaultTheme : resolvedTheme,
    )
    setBanner(null)
    setConfirmReset(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, savedBranding])

  // Drive live preview on the real running app while tab is open and toggle is on
  useEffect(() => {
    if (open && livePreview) setPreviewBranding(draft)
    else setPreviewBranding(null)
    return () => setPreviewBranding(null)
  }, [open, livePreview, draft, setPreviewBranding])

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(savedBranding), [draft, savedBranding])

  const patch = (next: Partial<UiBranding>) => {
    setDraft((prev) => ({ ...prev, ...next }))
    setBanner(null)
  }

  const patchSurface = (scheme: 'lightSurfaces' | 'darkSurfaces', key: 'bg' | 'surface' | 'surface2' | 'border', val: string) => {
    setDraft((prev) => {
      const nextMap = { ...prev[scheme] }
      if (!val.trim()) delete nextMap[key]
      else nextMap[key] = val
      return { ...prev, [scheme]: nextMap }
    })
    setBanner(null)
  }

  const applyPreset = (preset: (typeof BRAND_PRESETS)[number]) => {
    patch({
      enabled: true,
      accentColor: preset.accentColor,
      accentColorDark: '',
      defaultTheme: preset.defaultTheme,
      buttonRadius: preset.buttonRadius,
      headingFont: preset.headingFont,
      bodyFont: preset.bodyFont,
      welcomeTitleItalic: Boolean(preset.welcomeTitleItalic),
    })
    if (preset.defaultTheme !== 'system') setPreviewMode(preset.defaultTheme)
  }

  const handleUploadLogo = async (field: BrandLogoField, file: File) => {
    try {
      const dataUrl = await readLogoFileAsDataUrl(file)
      patch({ enabled: true, [field]: dataUrl })
    } catch {
      setBanner({ kind: 'err', text: t('branding.err.fileRead') })
    }
  }

  const runUrlAgent = async () => {
    const trimmed = siteUrl.trim()
    if (!trimmed || agentBusy) return
    setAgentBusy(true)
    setAgentError('')
    setBanner(null)
    setAgentStatus(t('branding.agent.workingUrl'))
    try {
      const res = await postJSON<ExtractResponse>('/api/admin/branding/extract-url', {
        url: trimmed,
        language: lang || 'pt',
      })
      const next = normalizeBranding({ ...res.branding, enabled: true })
      setDraft(next)
      setAgentResult(res)
      if (next.defaultTheme !== 'system') setPreviewMode(next.defaultTheme)
      setLivePreview(true)
    } catch (e) {
      setAgentError((e as Error).message || t('branding.agent.errGeneric'))
    } finally {
      setAgentBusy(false)
      setAgentStatus('')
    }
  }

  const runFolderAgent = async (fileList: FileList | File[]) => {
    if (!fileList || !fileList.length || agentBusy) return
    setAgentBusy(true)
    setAgentError('')
    setBanner(null)
    setAgentStatus(t('branding.agent.workingFolder'))
    try {
      const collected = await collectBrandFolder(fileList)
      if (!collected.files.length && !collected.assets.length && !collected.pptxSummary) {
        setAgentError(t('branding.agent.errNoFiles'))
        return
      }
      setAgentStatus(
        t('branding.agent.analyzingFolder', {
          files: collected.stats.textFilesCollected,
          assets: collected.stats.assetsCollected,
        }),
      )
      const res = await postJSON<ExtractResponse>('/api/admin/branding/extract-folder', {
        folderName: collected.folderName,
        files: collected.files,
        assets: collected.assets,
        pptxSummary: collected.pptxSummary,
        language: lang || 'pt',
      })
      const next = normalizeBranding({ ...res.branding, enabled: true })
      setDraft(next)
      setAgentResult(res)
      if (next.defaultTheme !== 'system') setPreviewMode(next.defaultTheme)
      setLivePreview(true)
    } catch (e) {
      setAgentError((e as Error).message || t('branding.agent.errGeneric'))
    } finally {
      setAgentBusy(false)
      setAgentStatus('')
    }
  }

  const assignCandidate = (slot: BrandLogoField, dataUrl: string) => {
    patch({ enabled: true, [slot]: dataUrl })
  }

  const handleSave = async () => {
    if (saving) return
    setSaving(true)
    setBanner(null)
    try {
      const normalized = normalizeBranding(draft)
      const res = await putJSON<{ branding: UiBranding }>('/api/admin/branding', normalized)
      applySavedBranding(res.branding)
      setDraft(res.branding)
      setBanner({ kind: 'ok', text: t('branding.savedNotice') })
    } catch (e) {
      setBanner({ kind: 'err', text: (e as Error).message || t('settings.saveFailed') })
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    if (resetting) return
    setResetting(true)
    setBanner(null)
    try {
      const res = await del<{ branding: UiBranding }>('/api/admin/branding')
      const fresh = normalizeBranding(res?.branding || DEFAULT_BRANDING)
      applySavedBranding(fresh)
      setDraft(fresh)
      setAgentResult(null)
      setConfirmReset(false)
      setBanner({ kind: 'ok', text: t('branding.resetNotice') })
    } catch (e) {
      setBanner({ kind: 'err', text: (e as Error).message || t('settings.saveFailed') })
    } finally {
      setResetting(false)
    }
  }

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(normalizeBranding(draft), null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${(draft.appName || 'ai-prism-branding').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleImportJson = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text())
      const next = normalizeBranding({ ...parsed, enabled: true })
      setDraft(next)
      setBanner({ kind: 'ok', text: t('branding.jsonImported') })
    } catch {
      setBanner({ kind: 'err', text: t('branding.err.invalidJson') })
    }
  }

  const sansFonts = CURATED_BRAND_FONTS.filter((f) => f.category === 'sans')
  const serifFonts = CURATED_BRAND_FONTS.filter((f) => f.category === 'serif')

  return (
    <div className="space-y-6 pb-4">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-title font-semibold flex items-center gap-2">
            <Icon.Palette size={17} /> {t('branding.title')}
          </h3>
          <p className="text-label text-[var(--muted)] mt-0.5">{t('branding.subtitle')}</p>
        </div>
        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-2 text-label font-medium text-[var(--text)] cursor-pointer">
            <span>{t('branding.enabledLabel')}</span>
            <Switch
              checked={draft.enabled}
              onChange={(on) => patch({ enabled: on })}
              label={t('branding.enabledLabel')}
            />
          </label>
        </div>
      </div>

      {/* Status banner */}
      {banner && (
        <div
          role="status"
          className={`rounded-control border px-3 py-2 text-label flex items-center gap-2 ${
            banner.kind === 'ok'
              ? 'border-[var(--success)] bg-[var(--success-soft)] text-[var(--success)]'
              : 'border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)]'
          }`}
        >
          {banner.kind === 'ok' ? <Icon.Check size={15} /> : <Icon.AlertTriangle size={15} />}
          <span>{banner.text}</span>
        </div>
      )}

      {/* AI Branding Agent */}
      <section className="rounded-card border border-[var(--accent)]/40 bg-[var(--accent-soft)]/50 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-body font-semibold flex items-center gap-2 text-[var(--text)]">
              <Icon.Wand size={16} className="text-[var(--accent-text)]" />
              {t('branding.agent.title')}
            </h4>
            <p className="text-label text-[var(--muted)] mt-0.5">{t('branding.agent.subtitle')}</p>
          </div>
          <div className="inline-flex rounded-control border border-[var(--border)] bg-[var(--surface)] p-0.5">
            <button
              type="button"
              onClick={() => setAgentMode('url')}
              className={`px-3 py-1.5 rounded-badge text-label font-medium inline-flex items-center gap-1.5 transition duration-fast ${
                agentMode === 'url'
                  ? 'bg-[var(--accent-strong)] text-[var(--on-accent)]'
                  : 'text-[var(--muted)] hover:text-[var(--text)]'
              }`}
            >
              <Icon.Globe2 size={14} /> {t('branding.agent.modeUrl')}
            </button>
            <button
              type="button"
              onClick={() => setAgentMode('folder')}
              className={`px-3 py-1.5 rounded-badge text-label font-medium inline-flex items-center gap-1.5 transition duration-fast ${
                agentMode === 'folder'
                  ? 'bg-[var(--accent-strong)] text-[var(--on-accent)]'
                  : 'text-[var(--muted)] hover:text-[var(--text)]'
              }`}
            >
              <Icon.Folder size={14} /> {t('branding.agent.modeFolder')}
            </button>
          </div>
        </div>

        {agentMode === 'url' ? (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              runUrlAgent()
            }}
            className="flex flex-col sm:flex-row gap-2"
          >
            <label htmlFor={urlInputId} className="sr-only">
              {t('branding.agent.urlPlaceholder')}
            </label>
            <input
              id={urlInputId}
              type="text"
              value={siteUrl}
              onChange={(e) => setSiteUrl(e.target.value)}
              disabled={agentBusy}
              placeholder={t('branding.agent.urlPlaceholder')}
              className="flex-1 min-h-10 rounded-control border border-[var(--border)] bg-[var(--surface)] px-3 text-body placeholder:text-[var(--faint)] focus:border-[var(--accent)]"
            />
            <button
              type="submit"
              disabled={agentBusy || !siteUrl.trim()}
              className="min-h-10 px-4 rounded-cta bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110 disabled:opacity-50 font-semibold text-label inline-flex items-center justify-center gap-1.5 shrink-0 transition duration-fast"
            >
              <Icon.Sparkle size={14} />
              {agentBusy ? t('branding.agent.extracting') : t('branding.agent.extractBtn')}
            </button>
          </form>
        ) : (
          <div
            onDragOver={(e) => {
              e.preventDefault()
              setDragActive(true)
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDragActive(false)
              if (e.dataTransfer.files?.length) runFolderAgent(e.dataTransfer.files)
            }}
            className={`rounded-control border border-dashed p-4 text-center space-y-2.5 transition duration-fast ${
              dragActive
                ? 'border-[var(--accent)] bg-[var(--surface)]'
                : 'border-[var(--border)] bg-[var(--surface)]/80'
            }`}
          >
            <p className="text-label text-[var(--muted)]">{t('branding.agent.folderHint')}</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                disabled={agentBusy}
                onClick={() => folderInputRef.current?.click()}
                className="min-h-9 px-3.5 rounded-cta bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110 disabled:opacity-50 font-semibold text-label inline-flex items-center gap-1.5 transition duration-fast"
              >
                <Icon.Folder size={14} /> {t('branding.agent.pickFolder')}
              </button>
              <button
                type="button"
                disabled={agentBusy}
                onClick={() => filesInputRef.current?.click()}
                className="min-h-9 px-3.5 rounded-control border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-label font-medium text-[var(--text)] inline-flex items-center gap-1.5 transition duration-fast"
              >
                <Icon.Upload size={14} /> {t('branding.agent.pickFiles')}
              </button>
            </div>
            <input
              ref={folderInputRef}
              type="file"
              webkitdirectory=""
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) runFolderAgent(e.target.files)
                e.target.value = ''
              }}
            />
            <input
              ref={filesInputRef}
              type="file"
              multiple
              accept=".zip,.pptx,.css,.scss,.json,.md,.txt,.html,.svg,.png,.jpg,.jpeg,.webp,.ico"
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) runFolderAgent(e.target.files)
                e.target.value = ''
              }}
            />
          </div>
        )}

        {agentStatus && (
          <p className="text-caption text-[var(--accent-text)] font-medium animate-pulse">{agentStatus}</p>
        )}
        {agentError && (
          <p className="text-label text-[var(--danger)] flex items-center gap-1.5">
            <Icon.AlertTriangle size={14} className="shrink-0" />
            <span>{agentError}</span>
          </p>
        )}

        {/* Agent extraction output: rationale, detected palette, logo candidates */}
        {agentResult && (
          <div className="rounded-control border border-[var(--border)] bg-[var(--surface)] p-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-label font-semibold text-[var(--text)] flex items-center gap-1.5">
                <Icon.Check size={14} className="text-[var(--success)]" />
                {t('branding.agent.resultTitle')}
              </div>
              <span className="text-caption text-[var(--faint)]">
                {agentResult.usedLlm && agentResult.modelUsed
                  ? t('branding.agent.usedModel', { model: agentResult.modelUsed })
                  : t('branding.agent.usedHeuristics')}
              </span>
            </div>

            {agentResult.rationale && (
              <p className="text-label text-[var(--muted)]">{agentResult.rationale}</p>
            )}

            {agentResult.signals?.colors && agentResult.signals.colors.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-caption font-medium text-[var(--faint)]">
                  {t('branding.agent.detectedColors')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {agentResult.signals.colors.slice(0, 10).map((c) => (
                    <button
                      key={c.hex}
                      type="button"
                      onClick={() => patch({ enabled: true, accentColor: c.hex })}
                      title={`${c.hex} (${c.sources.join(', ')})`}
                      className={`inline-flex items-center gap-1.5 rounded-pill border px-2 py-1 text-caption font-mono transition duration-fast ${
                        draft.accentColor.toUpperCase() === c.hex.toUpperCase()
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text)]'
                          : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--muted)] hover:text-[var(--text)]'
                      }`}
                    >
                      <span
                        className="w-3.5 h-3.5 rounded-full border border-[var(--border)] shrink-0"
                        /* data: extracted color swatch */
                        style={{ backgroundColor: c.hex }}
                      />
                      {c.hex}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {agentResult.candidates.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-caption font-medium text-[var(--faint)]">
                  {t('branding.agent.detectedLogos', { n: agentResult.candidates.length })}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {agentResult.candidates.map((cand) => (
                    <div
                      key={cand.id}
                      className="rounded-control border border-[var(--border)] bg-[var(--surface-2)] p-2 space-y-1.5"
                    >
                      <div
                        className={`h-12 rounded-badge grid place-items-center px-2 overflow-hidden ${
                          /* data: candidate logo contrast backdrop */ cand.toneHint === 'dark-bg' ? 'bg-[#111418]' : 'bg-[#F7F8FA]'
                        }`}
                      >
                        <img src={cand.dataUrl} alt={cand.label} className="max-h-10 max-w-full object-contain" />
                      </div>
                      <div className="text-caption text-[var(--muted)] truncate" title={cand.label}>
                        {cand.label}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {(
                          [
                            ['logoLight', t('branding.agent.assignSidebar')],
                            ['logoDark', t('branding.agent.assignDark')],
                            ['heroLogoLight', t('branding.agent.assignHero')],
                            ['iconMark', t('branding.agent.assignIcon')],
                          ] as const
                        ).map(([slot, label]) => (
                          <button
                            key={slot}
                            type="button"
                            onClick={() => assignCandidate(slot, cand.dataUrl)}
                            className={`px-1.5 py-0.5 rounded-badge text-caption font-medium border transition duration-fast ${
                              draft[slot] === cand.dataUrl
                                ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                                : 'border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] hover:text-[var(--text)]'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Live Preview */}
      <MiniBrandPreview draft={draft} mode={previewMode} onToggleMode={setPreviewMode} t={t} />

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2">
        <div className="flex items-center gap-2 text-label text-[var(--muted)]">
          <Icon.Eye size={15} />
          <span>{t('branding.livePreviewHint')}</span>
        </div>
        <Switch
          checked={livePreview}
          onChange={setLivePreview}
          label={t('branding.livePreviewToggle')}
        />
      </div>

      {/* Quick Presets */}
      <section className="space-y-2">
        <div className="text-label font-semibold text-[var(--text)]">{t('branding.presets.title')}</div>
        <div className="flex flex-wrap gap-2">
          {BRAND_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => applyPreset(p)}
              className="inline-flex items-center gap-2 rounded-pill border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] px-3 py-1.5 text-label font-medium text-[var(--text)] transition duration-fast"
            >
              <span
                className="w-3.5 h-3.5 rounded-full border border-[var(--border)] shrink-0"
                /* data: preset color swatch */
                style={{ backgroundColor: p.accentColor }}
              />
              {p.label}
            </button>
          ))}
        </div>
      </section>

      {/* Identity & Copy */}
      <section className="space-y-3 border-t border-[var(--border)] pt-5">
        <h4 className="text-body font-semibold text-[var(--text)]">{t('branding.section.identity')}</h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.appName')}</span>
            <input
              type="text"
              value={draft.appName}
              onChange={(e) => patch({ enabled: true, appName: e.target.value })}
              placeholder="Ex.: Natura IA, Fast Shop IA"
              className="w-full min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 text-body focus:border-[var(--accent)]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.sidebarTitle')}</span>
            <input
              type="text"
              value={draft.sidebarTitle}
              onChange={(e) => patch({ enabled: true, sidebarTitle: e.target.value })}
              placeholder={brandSidebarLabel({ ...draft, enabled: true, sidebarTitle: '' }, Boolean(draft.logoLight || draft.logoDark || draft.iconMark), t('branding.aiWord')) || 'AI Prism'}
              className="w-full min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 text-body focus:border-[var(--accent)]"
            />
            <span className="block text-caption text-[var(--faint)]">{t('branding.field.sidebarTitleHint', { word: t('branding.aiWord') })}</span>
          </label>
          <label className="block space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.browserTitle')}</span>
            <input
              type="text"
              value={draft.browserTitle}
              onChange={(e) => patch({ enabled: true, browserTitle: e.target.value })}
              placeholder={localizeAiWord(draft.appName, t('branding.aiWord')) || 'AI Prism'}
              className="w-full min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 text-body focus:border-[var(--accent)]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.poweredBy')}</span>
            <input
              type="text"
              value={draft.poweredByText}
              onChange={(e) => patch({ enabled: true, poweredByText: e.target.value })}
              placeholder={t('sidebar.poweredBy')}
              className="w-full min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 text-body focus:border-[var(--accent)]"
            />
          </label>
        </div>

        <div className="flex flex-wrap gap-4 pt-1">
          <label className="inline-flex items-center gap-2 text-label text-[var(--muted)] cursor-pointer">
            <input
              type="checkbox"
              checked={draft.hideSidebarTitle}
              onChange={(e) => patch({ enabled: true, hideSidebarTitle: e.target.checked })}
              className="rounded border-[var(--border)] accent-[var(--accent)]"
            />
            {t('branding.field.hideSidebarTitle')}
          </label>
          <label className="inline-flex items-center gap-2 text-label text-[var(--muted)] cursor-pointer">
            <input
              type="checkbox"
              checked={draft.hidePoweredBy}
              onChange={(e) => patch({ enabled: true, hidePoweredBy: e.target.checked })}
              className="rounded border-[var(--border)] accent-[var(--accent)]"
            />
            {t('branding.field.hidePoweredBy')}
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 pt-1">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.welcomeTitle')}</span>
              <label className="inline-flex items-center gap-1.5 text-caption text-[var(--muted)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.welcomeTitleItalic}
                  onChange={(e) => patch({ enabled: true, welcomeTitleItalic: e.target.checked })}
                  className="rounded border-[var(--border)] accent-[var(--accent)]"
                />
                {t('branding.field.welcomeItalic')}
              </label>
            </div>
            <input
              type="text"
              value={draft.welcomeTitle}
              onChange={(e) => patch({ enabled: true, welcomeTitle: e.target.value })}
              placeholder={t('branding.field.welcomeTitlePlaceholder')}
              className="w-full min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 text-body focus:border-[var(--accent)]"
            />
          </div>
          <label className="block space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.welcomeSubtitle')}</span>
            <textarea
              rows={2}
              value={draft.welcomeSubtitle}
              onChange={(e) => patch({ enabled: true, welcomeSubtitle: e.target.value })}
              placeholder={t('welcome.subtitle')}
              className="w-full rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-body focus:border-[var(--accent)] resize-none"
            />
          </label>
        </div>
      </section>

      {/* Logos & Icons */}
      <section className="space-y-3 border-t border-[var(--border)] pt-5">
        <div>
          <h4 className="text-body font-semibold text-[var(--text)]">{t('branding.section.logos')}</h4>
          <p className="text-caption text-[var(--muted)] mt-0.5">{t('branding.logos.hint')}</p>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
          <LogoSlotCard
            label={t('branding.logos.sidebarLight')}
            hint={t('branding.logos.sidebarLightHint')}
            value={draft.logoLight}
            onUpload={(f) => handleUploadLogo('logoLight', f)}
            onClear={() => patch({ logoLight: null })}
            t={t}
          />
          <LogoSlotCard
            label={t('branding.logos.sidebarDark')}
            hint={t('branding.logos.sidebarDarkHint')}
            value={draft.logoDark}
            darkBg
            onUpload={(f) => handleUploadLogo('logoDark', f)}
            onClear={() => patch({ logoDark: null })}
            t={t}
          />
          <LogoSlotCard
            label={t('branding.logos.heroLight')}
            hint={t('branding.logos.heroLightHint')}
            value={draft.heroLogoLight}
            onUpload={(f) => handleUploadLogo('heroLogoLight', f)}
            onClear={() => patch({ heroLogoLight: null })}
            t={t}
          />
          <LogoSlotCard
            label={t('branding.logos.heroDark')}
            hint={t('branding.logos.heroDarkHint')}
            value={draft.heroLogoDark}
            darkBg
            onUpload={(f) => handleUploadLogo('heroLogoDark', f)}
            onClear={() => patch({ heroLogoDark: null })}
            t={t}
          />
          <LogoSlotCard
            label={t('branding.logos.iconMark')}
            hint={t('branding.logos.iconMarkHint')}
            value={draft.iconMark}
            onUpload={(f) => handleUploadLogo('iconMark', f)}
            onClear={() => patch({ iconMark: null })}
            t={t}
          />
          <LogoSlotCard
            label={t('branding.logos.favicon')}
            hint={t('branding.logos.faviconHint')}
            value={draft.favicon}
            onUpload={(f) => handleUploadLogo('favicon', f)}
            onClear={() => patch({ favicon: null })}
            t={t}
          />
        </div>
      </section>

      {/* Colors, Theme & Shape */}
      <section className="space-y-4 border-t border-[var(--border)] pt-5">
        <h4 className="text-body font-semibold text-[var(--text)]">{t('branding.section.colors')}</h4>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {/* Primary accent */}
          <div className="space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.accentColor')}</span>
            <div className="flex items-center gap-2">
              <input
                type="color"
                /* data: color picker value */
                value={normalizeHex(draft.accentColor) || DEFAULT_BRANDING.accentColor}
                onChange={(e) => patch({ enabled: true, accentColor: e.target.value.toUpperCase() })}
                aria-label={t('branding.field.accentColor')}
                className="w-10 h-9 rounded-control border border-[var(--border)] bg-transparent cursor-pointer p-0.5"
              />
              <input
                type="text"
                value={draft.accentColor}
                onChange={(e) => patch({ enabled: true, accentColor: e.target.value })}
                placeholder={DEFAULT_BRANDING.accentColor}
                className="flex-1 min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 font-mono text-body focus:border-[var(--accent)]"
              />
            </div>
          </div>

          {/* Optional dark accent override */}
          <div className="space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.accentColorDark')}</span>
            <div className="flex items-center gap-2">
              <input
                type="color"
                /* data: dark color picker value */
                value={normalizeHex(draft.accentColorDark) || normalizeHex(draft.accentColor) || DEFAULT_BRANDING.accentColor}
                onChange={(e) => patch({ enabled: true, accentColorDark: e.target.value.toUpperCase() })}
                aria-label={t('branding.field.accentColorDark')}
                className="w-10 h-9 rounded-control border border-[var(--border)] bg-transparent cursor-pointer p-0.5"
              />
              <input
                type="text"
                value={draft.accentColorDark}
                onChange={(e) => patch({ enabled: true, accentColorDark: e.target.value })}
                placeholder={t('branding.field.autoDerived')}
                className="flex-1 min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 font-mono text-body focus:border-[var(--accent)]"
              />
              {draft.accentColorDark && (
                <button
                  type="button"
                  onClick={() => patch({ accentColorDark: '' })}
                  className="px-2 h-9 rounded-control border border-[var(--border)] text-caption text-[var(--muted)] hover:text-[var(--text)]"
                >
                  <Icon.Close size={13} />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Default theme + Button radius */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.defaultTheme')}</span>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  ['light', t('personal.theme.light')],
                  ['dark', t('personal.theme.dark')],
                  ['system', t('personal.theme.system')],
                ] as [BrandThemeMode, string][]
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    patch({ enabled: true, defaultTheme: id })
                    if (id !== 'system') setPreviewMode(id)
                  }}
                  className={`min-h-9 rounded-control border text-label font-medium transition duration-fast ${
                    draft.defaultTheme === id
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--muted)] hover:text-[var(--text)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.buttonRadius')}</span>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  ['sharp', t('branding.radius.sharp'), 'rounded-none'],
                  ['rounded', t('branding.radius.rounded'), 'rounded-control'],
                  ['pill', t('branding.radius.pill'), 'rounded-full'],
                ] as [BrandButtonRadius, string, string][]
              ).map(([id, label, cls]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => patch({ enabled: true, buttonRadius: id })}
                  className={`min-h-9 border text-label font-medium transition duration-fast ${cls} ${
                    draft.buttonRadius === id
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border)] bg-[var(--surface-2)] text-[var(--muted)] hover:text-[var(--text)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Typography */}
      <section className="space-y-3 border-t border-[var(--border)] pt-5">
        <h4 className="text-body font-semibold text-[var(--text)]">{t('branding.section.typography')}</h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.headingFont')}</span>
            <select
              value={draft.headingFont}
              onChange={(e) => patch({ enabled: true, headingFont: e.target.value })}
              className="w-full min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 text-body focus:border-[var(--accent)]"
            >
              <optgroup label="Sans-serif">
                {sansFonts.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Serif">
                {serifFonts.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-label font-medium text-[var(--muted)]">{t('branding.field.bodyFont')}</span>
            <select
              value={draft.bodyFont}
              onChange={(e) => patch({ enabled: true, bodyFont: e.target.value })}
              className="w-full min-h-9 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-3 text-body focus:border-[var(--accent)]"
            >
              <optgroup label="Sans-serif">
                {sansFonts.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Serif">
                {serifFonts.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
        </div>
      </section>

      {/* Advanced: Surface Overrides & JSON Export/Import */}
      <Disclosure title={t('settings.advanced')} hint={t('branding.advancedHint')}>
        <div className="space-y-4">
          {(['lightSurfaces', 'darkSurfaces'] as const).map((scheme) => (
            <div key={scheme} className="space-y-2">
              <div className="text-label font-medium text-[var(--text)]">
                {scheme === 'lightSurfaces' ? t('branding.surfaces.light') : t('branding.surfaces.dark')}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {(['bg', 'surface', 'surface2', 'border'] as const).map((k) => (
                  <label key={k} className="block space-y-1">
                    <span className="text-caption text-[var(--muted)]">{k}</span>
                    <div className="flex items-center gap-1">
                      <input
                        type="color"
                        /* data: surface color picker default */
                        value={normalizeHex(draft[scheme][k]) || (scheme === 'lightSurfaces' ? '#F7F8FA' : '#111418')}
                        onChange={(e) => patchSurface(scheme, k, e.target.value.toUpperCase())}
                        className="w-7 h-8 rounded border border-[var(--border)] bg-transparent p-0.5 cursor-pointer shrink-0"
                      />
                      <input
                        type="text"
                        value={draft[scheme][k] || ''}
                        onChange={(e) => patchSurface(scheme, k, e.target.value)}
                        placeholder={t('branding.field.autoDerived')}
                        className="w-full min-w-0 h-8 rounded-control border border-[var(--border)] bg-[var(--surface-2)] px-2 font-mono text-caption"
                      />
                    </div>
                  </label>
                ))}
              </div>
            </div>
          ))}

          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border)]">
            <button
              type="button"
              onClick={handleExportJson}
              className="min-h-8 px-3 rounded-control border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-caption font-medium text-[var(--text)] inline-flex items-center gap-1.5"
            >
              <Icon.Download size={13} /> {t('branding.exportJson')}
            </button>
            <button
              type="button"
              onClick={() => jsonImportRef.current?.click()}
              className="min-h-8 px-3 rounded-control border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-caption font-medium text-[var(--text)] inline-flex items-center gap-1.5"
            >
              <Icon.Upload size={13} /> {t('branding.importJson')}
            </button>
            <input
              ref={jsonImportRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) handleImportJson(f)
                e.target.value = ''
              }}
            />
          </div>
        </div>
      </Disclosure>

      {/* Action Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-4">
        <div>
          {confirmReset ? (
            <div className="inline-flex items-center gap-2">
              <span className="text-label text-[var(--danger)] font-medium">{t('branding.resetConfirm')}</span>
              <button
                type="button"
                disabled={resetting}
                onClick={handleReset}
                className="min-h-9 px-3 rounded-control bg-[var(--danger)] text-[var(--on-accent)] text-label font-semibold disabled:opacity-50"
              >
                {resetting ? t('branding.resetting') : t('branding.resetConfirmBtn')}
              </button>
              <button
                type="button"
                onClick={() => setConfirmReset(false)}
                className="min-h-9 px-3 rounded-control border border-[var(--border)] text-label text-[var(--muted)]"
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmReset(true)}
              className="min-h-9 px-3 rounded-control border border-[var(--border)] text-label font-medium text-[var(--muted)] hover:text-[var(--danger)] hover:border-[var(--danger)] transition duration-fast"
            >
              {t('branding.resetBtn')}
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {dirty && (
            <button
              type="button"
              onClick={() => setDraft(savedBranding)}
              className="min-h-10 px-3.5 rounded-control border border-[var(--border)] bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-label font-medium text-[var(--text)]"
            >
              {t('branding.discardBtn')}
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className="min-h-10 px-4 rounded-cta bg-[var(--accent-strong)] text-[var(--on-accent)] hover:brightness-110 disabled:opacity-50 font-semibold text-body inline-flex items-center gap-1.5 transition duration-fast"
          >
            <Icon.Check size={15} />
            {saving ? t('branding.savingBtn') : t('branding.saveBtn')}
          </button>
        </div>
      </div>
    </div>
  )
}
