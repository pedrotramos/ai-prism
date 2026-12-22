/** Prepend the reconstructed token <style> to the top of a card's <head> (or <html>, or the document) so token-driven colors resolve inside the iframe. */
export function withTokens(html: string, tokenStyle: string): string {
  if (!tokenStyle || typeof html !== 'string') return html
  const inject = `<style data-ds-tokens>${tokenStyle}</style>`
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + inject)
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => m + inject)
  return inject + html
}
