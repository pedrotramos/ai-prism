import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { getJSON } from '../api.ts'
import { useT } from './i18n.tsx'
import {
  BRAND_MANAGED_CSS_VARS,
  DEFAULT_BRANDING,
  brandFontsHref,
  deriveThemeVars,
  brandAssistantName,
  localizeAiWord,
  normalizeBranding,
  pickBrandLogo,
} from '../../../shared/branding.ts'
import type { UiBranding } from '../../../shared/branding.ts'

const STORAGE_KEY = 'prism-branding-cache'
const FONTS_LINK_ID = 'prism-brand-fonts'
const DEFAULT_TITLE = 'AI Prism'
const DEFAULT_FAVICON = '/favicon.svg'

function readCachedBranding(): UiBranding {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_BRANDING
    return normalizeBranding(JSON.parse(raw))
  } catch {
    return DEFAULT_BRANDING
  }
}

function writeCachedBranding(b: UiBranding): void {
  try {
    if (!b.enabled) localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(b))
  } catch {
    // quota or private browsing — non-fatal
  }
}

function currentDomTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark'
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
}

function applyBrandingToDom(branding: UiBranding, mode: 'light' | 'dark', aiWord: string): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement

  // 1. CSS custom properties
  if (!branding.enabled) {
    for (const v of BRAND_MANAGED_CSS_VARS) root.style.removeProperty(v)
  } else {
    const { vars } = deriveThemeVars(branding, mode)
    for (const v of BRAND_MANAGED_CSS_VARS) {
      if (vars[v] !== undefined) root.style.setProperty(v, vars[v]!)
      else root.style.removeProperty(v)
    }
  }

  // 2. Brand fonts stylesheet (same origin: the egress CSP allows fonts and stylesheets from 'self' only)
  const existingFontLink = document.getElementById(FONTS_LINK_ID) as HTMLLinkElement | null
  const fontsUrl = branding.enabled ? brandFontsHref(branding.headingFont, branding.bodyFont) : null
  if (fontsUrl) {
    if (existingFontLink) {
      if (existingFontLink.getAttribute('href') !== fontsUrl) existingFontLink.setAttribute('href', fontsUrl)
    } else {
      const link = document.createElement('link')
      link.id = FONTS_LINK_ID
      link.rel = 'stylesheet'
      link.href = fontsUrl
      document.head.appendChild(link)
    }
  } else if (existingFontLink) {
    existingFontLink.remove()
  }

  // 3. Browser tab title
  document.title = branding.enabled
    ? localizeAiWord(branding.browserTitle || branding.appName, aiWord) || DEFAULT_TITLE
    : DEFAULT_TITLE

  // 4. Favicon
  const faviconHref = branding.enabled
    ? pickBrandLogo(branding, 'favicon', mode) || DEFAULT_FAVICON
    : DEFAULT_FAVICON
  let iconEl = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (!iconEl) {
    iconEl = document.createElement('link')
    iconEl.rel = 'icon'
    document.head.appendChild(iconEl)
  }
  if (iconEl.getAttribute('href') !== faviconHref) {
    iconEl.setAttribute('href', faviconHref)
    if (faviconHref.startsWith('data:image/svg+xml') || faviconHref.endsWith('.svg')) {
      iconEl.type = 'image/svg+xml'
    } else if (faviconHref.startsWith('data:image/png')) {
      iconEl.type = 'image/png'
    } else {
      iconEl.removeAttribute('type')
    }
  }
}

export interface BrandingContextValue {
  branding: UiBranding
  savedBranding: UiBranding
  loaded: boolean
  resolvedTheme: 'light' | 'dark'
  previewActive: boolean
  setPreviewBranding: (draft: UiBranding | null) => void
  applySavedBranding: (next: UiBranding) => void
  refreshBranding: () => Promise<UiBranding>
}

const BrandingContext = createContext<BrandingContextValue>({
  branding: DEFAULT_BRANDING,
  savedBranding: DEFAULT_BRANDING,
  loaded: false,
  resolvedTheme: 'dark',
  previewActive: false,
  setPreviewBranding: () => {},
  applySavedBranding: () => {},
  refreshBranding: async () => DEFAULT_BRANDING,
})

export function BrandingProvider({ children }: { children: ReactNode }) {
  const [savedBranding, setSavedBranding] = useState<UiBranding>(() => readCachedBranding())
  const [previewBranding, setPreviewBranding] = useState<UiBranding | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() => currentDomTheme())

  const branding = previewBranding ?? savedBranding

  // Track live data-theme switches (from PersonalTab or OS matchMedia)
  useEffect(() => {
    const sync = () => setResolvedTheme(currentDomTheme())
    sync()
    const obs = new MutationObserver(sync)
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => obs.disconnect()
  }, [])

  // the "AI" word of the brand name follows the user's interface language (IA in pt/es, AI in en)
  const aiWord = (useT() as (key: string) => string)('branding.aiWord')

  // Apply branding CSS vars, fonts, title, and favicon immediately
  useEffect(() => {
    applyBrandingToDom(branding, resolvedTheme, aiWord)
  }, [branding, resolvedTheme, aiWord])

  const applySavedBranding = useCallback((raw: UiBranding) => {
    const next = normalizeBranding(raw)
    setSavedBranding(next)
    writeCachedBranding(next)
  }, [])

  const refreshBranding = useCallback(async () => {
    try {
      const res = await getJSON<{ branding?: unknown }>('/api/branding')
      const next = normalizeBranding(res?.branding)
      setSavedBranding(next)
      writeCachedBranding(next)
      setLoaded(true)
      return next
    } catch {
      setLoaded(true)
      return savedBranding
    }
  }, [savedBranding])

  useEffect(() => {
    refreshBranding()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const value = useMemo<BrandingContextValue>(
    () => ({
      branding,
      savedBranding,
      loaded,
      resolvedTheme,
      previewActive: previewBranding !== null,
      setPreviewBranding,
      applySavedBranding,
      refreshBranding,
    }),
    [branding, savedBranding, loaded, resolvedTheme, previewBranding, applySavedBranding, refreshBranding],
  )

  return <BrandingContext.Provider value={value}>{children}</BrandingContext.Provider>
}

export function useBranding(): BrandingContextValue {
  return useContext(BrandingContext)
}

/** The assistant's display name: the branded app name while branding is on, 'AI Prism' (message.aiName) while it is off. The same branding the sidebar reads. */
export function useAssistantName(): string {
  const { branding } = useBranding()
  const t = useT()
  return brandAssistantName(branding, t('branding.aiWord'), t('message.aiName'))
}
