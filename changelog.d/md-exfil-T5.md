### Security

- **The HTML slide sanitizer closes the click-free leak paths (md-exfil T5).** `sanitizeHtmlDeck` now
  removes `on*` handlers, `javascript:`/`vbscript:`, `<meta>`, `<base>`, `<link>`, `<iframe|frame|object|embed|form>`,
  `ping` and every remote reference (`src`, `srcset`, `poster`, media `href`, `url()` and `@import`), recording only the
  host in `egress_blocked`. Inline styles, SVG, `data:` images and `data-ds-asset-id` remain. The same filter runs on
  read (`GET /api/decks/:id`), so old slides come out clean without a new save. A single-quoted `data-ds-asset-id`
  now resolves to the design system asset.
  Any remote `url()` in any attribute value (including SVG `cursor`) or CSS property is removed, hosts
  cited in removed `on*` handlers are recorded (host only), and the `deck-html` snapshots of chat messages are also
  cleaned on read (`GET /api/sessions/:id/messages`).
