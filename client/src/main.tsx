import './lib/zodJitless.ts' // first: zod must be jitless before any schema is built (CSP forbids eval)
import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.tsx'
import ErrorBoundary from './app/ErrorBoundary.tsx'
import { I18nProvider } from './lib/i18n.tsx'
import { BrandingProvider } from './lib/branding.tsx'
import { startDbKeepAlive } from './lib/keepAlive.ts'
import StaleChunkNotice from './app/StaleChunkNotice.tsx'
import { installStaleChunkNotice } from './lib/staleChunk.ts'
import './index.css'

// a lazy chunk that vanished after a redeploy: tell the user to reload (never reload by ourselves)
installStaleChunkNotice()

// The UI-language preference lives here (above App) so the whole tree — App
// included — renders under the I18nProvider and can call useT(). App receives
// uiLang + setUiLang as props and forwards the setter to Preferences.
// The outermost ErrorBoundary sits inside the provider so its "Something went
// wrong" card is translated; a render error never leaves a white page.
function Root() {
  const [uiLang, setUiLang] = useState(() => localStorage.getItem('prism-ui-lang') || 'auto')
  useEffect(() => {
    localStorage.setItem('prism-ui-lang', uiLang)
    document.documentElement.setAttribute(
      'lang',
      uiLang === 'auto' ? navigator.language || 'pt-BR' : uiLang
    )
  }, [uiLang])
  // scale to zero: a visible tab keeps the Lakebase endpoint awake (lib/keepAlive.js)
  useEffect(() => startDbKeepAlive(), [])
  return (
    <I18nProvider uiLang={uiLang}>
      <BrandingProvider>
        {/* the notice lives OUTSIDE the error boundary (a failed lazy route chunk crashes the boundary's subtree, which
            would unmount it) and in flow above the app, so it never covers the composer or any other control */}
        <div className="flex h-full flex-col">
          <StaleChunkNotice />
          <div className="min-h-0 flex-1">
            <ErrorBoundary variant="app">
              <App uiLang={uiLang} setUiLang={setUiLang} />
            </ErrorBoundary>
          </div>
        </div>
      </BrandingProvider>
    </I18nProvider>
  )
}

// index.html always ships #root
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
)
