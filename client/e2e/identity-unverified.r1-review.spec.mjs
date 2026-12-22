import { test, expect } from '@playwright/test'
import { newVariantContext } from './lib.mjs'

for (const { locale, retryText, activeText } of [
  { locale: 'en-US', retryText: 'We couldn’t verify your identity right now', activeText: 'Your session is still active; try again in a moment.' },
  { locale: 'pt-BR', retryText: 'Não foi possível verificar sua identidade agora', activeText: 'Sua sessão continua ativa; tente de novo em instantes.' },
  { locale: 'es-ES', retryText: 'No pudimos verificar tu identidad en este momento', activeText: 'Tu sesión sigue activa; inténtalo de nuevo en un momento.' },
]) {
  test(`identity_unverified shows retryable copy and keeps the chat session active (${locale})`, async ({ browser }) => {
    const context = await newVariantContext(browser, { theme: 'dark', mobile: false, locale })
    const page = await context.newPage()
    await page.goto('/#/chat')
    await page.evaluate(() => {
      const originalFetch = window.fetch.bind(window)
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        if (/\/api\/chat$/.test(url)) return Promise.resolve(new Response(JSON.stringify({ error: 'identity_unverified', code: 'identity_unverified' }), { status: 503, headers: { 'content-type': 'application/json' } }))
        return originalFetch(input, init)
      }
    })
    await page.locator('textarea').first().fill('Review the deployment notes')
    const send = page.getByRole('button', { name: /^(Send|Enviar)$/ })
    await expect(send).toBeEnabled()
    await send.click()
    await expect(page.getByRole('alert')).toContainText(retryText)
    await expect(page.getByRole('alert')).toContainText(activeText)
    await expect(page.locator('textarea').first()).toBeVisible()
    await expect(page).toHaveURL(/#\/chat$/)
    await context.close()
  })
}
