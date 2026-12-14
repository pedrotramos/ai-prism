import { useCallback, useEffect, useState } from 'react'
import { setExternalAssetOrigins } from '../../lib/egressPolicy.ts'
import { getJSON } from '../../api.ts'
import { loadPreferences } from '../../lib/preferences.ts'
import { NO_ROUTING, parseRouting } from '../../lib/modelRouting.ts'
import { AUTO_MODEL, newChatModelId } from '../../../../shared/defaultModel.ts'
import type { RoutingInfo } from '../../lib/modelRouting.ts'
import { useBranding } from '../../lib/branding.tsx'
import { archiveSupport } from '../../lib/folderBundle.ts'
import type { ArchiveSupport } from '../../lib/folderBundle.ts'

// Who the user is, what the org enabled (models, file types, tool policy) and
// the personal preferences kept in localStorage (theme, response language,
// notifications, chat and image model), plus the Settings dialog's open state.
// The UI language lives above the I18nProvider (main.tsx) and is not here.

/** A model entry of GET /api/models, as far as the shell reads it (the server sends more). */
export interface CatalogModel {
  id: string
  label: string
  provider: string
  recommended?: boolean
  vision?: boolean
  tools?: boolean
  reasoning?: { levels?: string[]; [k: string]: unknown } | boolean | null
}

interface ImageModelsPayload {
  models?: unknown[]
  defaultId?: string | null
  selected?: string
}

const stored = (key: string, fallback: string = ''): string => {
  try {
    return localStorage.getItem(key) || fallback
  } catch {
    return fallback
  }
}
const persist = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value)
  } catch {}
}

export function useSettingsState({ notifyError }: { notifyError: (err: unknown) => void }) {
  const { branding } = useBranding()
  // 'dark' | 'light' | 'system' (if user hasn't picked one manually, follow org branding default)
  const [theme, setThemeState] = useState(() => {
    const manual = stored('prism-theme-manual')
    if (manual) return stored('prism-theme', 'system')
    return branding.enabled ? branding.defaultTheme : stored('prism-theme', 'system')
  })
  const setTheme = useCallback((next: string) => {
    persist('prism-theme-manual', '1')
    persist('prism-theme', next)
    setThemeState(next)
  }, [])

  // Follow org branding defaultTheme automatically for users who haven't explicitly picked a theme
  useEffect(() => {
    if (!branding.enabled) return
    if (stored('prism-theme-manual')) return
    setThemeState(branding.defaultTheme)
  }, [branding.enabled, branding.defaultTheme])
  const [responseLang, setResponseLang] = useState(() => stored('prism-response-lang', 'auto'))
  const [notify, setNotify] = useState(() => stored('prism-notify') === '1')
  const [email, setEmail] = useState('')
  const [isAdmin, setIsAdmin] = useState(false)
  const [models, setModels] = useState<CatalogModel[]>([])
  // smart routing (GET /api/models `routing`): the picker offers Auto only while `available`
  const [routing, setRouting] = useState<RoutingInfo>(NO_ROUTING)
  const [supportedExt, setSupportedExt] = useState<string[]>([])
  const [mediaExt, setMediaExt] = useState<string[]>([])
  // ZIP / folder attachments (B31): null while the server does not publish them (ARCHIVE_UPLOADS=off), so the UI hides every entry point
  const [archive, setArchive] = useState<ArchiveSupport | null>(null)
  const [model, setModel] = useState<string | undefined>(() => stored('prism-model'))
  // the model the USER saved as their new-chat preference (Settings → Preferences). Distinct from `model`, which also holds the
  // implicit default and the open chat's model: only this one is an explicit choice that the Auto default must not override.
  const [preferred, setPreferred] = useState<string | undefined>(() => stored('prism-model-pref') || undefined)
  const choosePreferredModel = (id: string) => {
    persist('prism-model-pref', id)
    setPreferred(id)
    setModel(id)
  }
  // image-generation model: '' means "use the org default" (resolved server-side)
  const [imageModel, setImageModel] = useState(() => stored('prism-image-model'))
  // image-model entries: the shape belongs to PersonalTab, which lists them
  const [imageModels, setImageModels] = useState<unknown[]>([])
  // which model the default image selection resolves to, so the UI can name it
  // explicitly instead of an opaque "Default"
  const [imageModelDefaultId, setImageModelDefaultId] = useState<string | null>(null)
  // org tool policy ({ [toolKey]: boolean }); a missing key means enabled.
  const [toolPolicy, setToolPolicy] = useState<Record<string, boolean>>({})
  // the user's turns can offer web search now (org policy on and a backend up): the tools menu lists it only then
  const [webSearchAvailable, setWebSearchAvailable] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState<string | null>(null)

  // theme: 'dark' | 'light' | 'system'. 'system' follows the OS preference live
  // (via matchMedia) so the app tracks a mid-session OS switch without a reload.
  useEffect(() => {
    if (stored('prism-theme-manual')) persist('prism-theme', theme)
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const resolved = theme === 'system' ? (mq.matches ? 'dark' : 'light') : theme
      document.documentElement.setAttribute('data-theme', resolved)
    }
    apply()
    if (theme === 'system') {
      mq.addEventListener('change', apply)
      return () => mq.removeEventListener('change', apply)
    }
  }, [theme])
  // response language is sent with every turn as `responseLang`
  useEffect(() => persist('prism-response-lang', responseLang), [responseLang])
  useEffect(() => persist('prism-notify', notify ? '1' : '0'), [notify])
  useEffect(() => {
    if (model) persist('prism-model', model)
  }, [model])
  useEffect(() => persist('prism-image-model', imageModel || ''), [imageModel])

  const applyModels = (m: { models: CatalogModel[]; supported_extensions: string[]; media_extensions?: string[]; archive_extensions?: string[]; archive_policy?: unknown; routing?: unknown }) => {
    const r = parseRouting(m.routing)
    setRouting(r)
    setModels(m.models)
    setSupportedExt(m.supported_extensions)
    setMediaExt(m.media_extensions || [])
    setArchive(archiveSupport(m.archive_extensions, m.archive_policy))
    // a saved preference can point at an endpoint that no longer exists in the
    // catalog (ids change as models are updated) — drop it so the UI doesn't
    // sit on a phantom id (which would silently fall back to MODELS[0]
    // server-side on every turn)
    // 'auto' is not a catalog entry: it is valid while the server says routing is available
    setModel((prev) => (prev && ((prev === AUTO_MODEL && r.available) || m.models.some((x) => x.id === prev)) ? prev : newChatModelId({ preferred, models: m.models, routingAvailable: r.available })))
  }

  // boot: /api/me and /api/models are independent — fetched in parallel so the
  // model picker isn't gated behind the identity round-trip. Throws on failure
  // (the caller shows it); image models and tool policy are best-effort.
  const loadCatalog = async () => {
    const [me, m] = await Promise.all([
      getJSON<{ email: string; isAdmin?: boolean; externalAssetOrigins?: string[] }>('/api/me'),
      getJSON<Parameters<typeof applyModels>[0]>('/api/models'),
    ])
    setEmail(me.email)
    setIsAdmin(!!me.isAdmin)
    // image egress allowlist (md-exfil T4); absent = empty = every external image is a placeholder
    setExternalAssetOrigins(me.externalAssetOrigins)
    applyModels(m)
    getJSON<ImageModelsPayload>('/api/image-models')
      .then((im) => {
        setImageModels(im.models || [])
        setImageModelDefaultId(im.defaultId || null)
        // prefer the server-persisted selection; fall back to the local one
        if (im.selected) setImageModel(im.selected)
      })
      .catch(() => {})
    loadPreferences()
    // absent keys mean enabled, so a failure leaves everything available
    getJSON<{ policy?: Record<string, boolean>; webSearch?: boolean }>('/api/tool-policy')
      .then((tp) => {
        setToolPolicy(tp.policy || {})
        setWebSearchAvailable(tp.webSearch === true)
      })
      .catch(() => {})
  }

  // refetch after an admin edits an endpoint in Settings, so the picker's
  // names/blurbs/availability update live instead of only after a reload
  const refreshModels = useCallback(async () => {
    try {
      const m = await getJSON<Parameters<typeof applyModels>[0]>('/api/models')
      applyModels(m)
      return m.models
    } catch (e) {
      notifyError(e)
      return [] as CatalogModel[]
    }
  }, [notifyError])

  const openSettings = (tab: string | null = null) => {
    setSettingsTab(tab)
    setSettingsOpen(true)
  }
  const closeSettings = () => {
    setSettingsOpen(false)
    setSettingsTab(null)
  }

  return {
    theme, setTheme, responseLang, setResponseLang, notify, setNotify, email, isAdmin,
    models, routing, newChatModel: newChatModelId({ preferred, models, routingAvailable: routing.available }), choosePreferredModel, supportedExt, mediaExt, archive, model, setModel, imageModel, setImageModel, imageModels, imageModelDefaultId,
    toolPolicy, webSearchAvailable, settingsOpen, settingsTab, openSettings, closeSettings, loadCatalog, refreshModels,
  }
}

export type SettingsState = ReturnType<typeof useSettingsState>
