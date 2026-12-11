### Added

- **Runtime visual identity (white-label)**: new admin tab in Settings →
  Administration → **Branding & UI** to customize the app name, sidebar labels,
  browser title, welcome message (title, italic, subtitle), footer, logos (sidebar
  light/dark, hero light/dark, compact icon, favicon), accent color (with an override
  for dark mode), default theme (light/dark/system), button shape, typography
  (curated fonts) and optional surfaces. It applies to all users immediately, with no new
  deploy. It has a live preview (light/dark and across the whole app), a WCAG AA contrast badge,
  presets and JSON export/import.
- **Derived tokens with AA contrast**: `shared/branding.ts` derives `--accent`,
  `--accent-strong`, `--on-accent`, `--accent-soft`, `--accent-text`, `--focus-ring`, `--link`,
  radii and fonts from one color, guaranteeing contrast >= 4.5:1 in both themes (including on
  hover). SVGs are sanitized (no `<script>`, `<foreignObject>`, handlers or external
  URLs) and every logo is stored as a `data:` URL, with no hotlinking.
- **Visual identity agent**: from the company's website URL (all fetches via
  `safeGet`, with SSRF protection) or from a brand folder/files (`.css`, `.json` tokens,
  `_ds_manifest.json`, `.md`, `.zip`, `.pptx`, logos, screenshots), it extracts name, palette,
  typography, button shape, theme and logos, and synthesizes the theme through the AI Gateway (with vision
  when there are images), with a heuristic fallback without an LLM. It only uses the company's own brand as the logo
  (home link, header, page config, schema.org), discards partner logos, product
  photos and banners, ignores the default tokens of platforms (VTEX FastStore,
  Bootstrap, Tailwind...), reads the colors from the logo itself and generates the dark/white version of a
  monochrome logo for the other theme.
- **Brand fonts without opening the CSP**: IBM Plex Sans/Serif (already bundled) are the default; the
  other curated fonts go through a same-origin proxy (`GET /api/branding/fonts.css` and
  `/api/branding/fonts/...`, `server/brandingFonts.ts`) that only accepts families from the catalog and
  `.woff2` files from `fonts.gstatic.com`, so the egress CSP stays `'self'` only.
- The sidebar text is empty by default: next to the brand logo the word
  "IA" appears in each user's language (IA in Portuguese and Spanish, AI in English). "IA"/"AI" typed
  by the admin, or at the end of the app name ("Natura IA"), also follows the viewer's language.
- The brand color also takes over `--action`/`--on-action` (primary buttons, send, toasts) and the
  custom surfaces include `--raised`, following the redesign tokens.
- Routes `GET /api/branding`, `PUT`/`DELETE /api/admin/branding`,
  `POST /api/admin/branding/extract-url` and `POST /api/admin/branding/extract-folder`
  (`server/routes/branding.ts`), with body limits in `server/middleware/security.ts` and
  registration in `ADMIN_MUTATION_ROUTES`.

### Changed

- Users who never chose a theme follow the default theme set by the admin
  (`prism-theme-manual` marks an explicit choice).
- Without a wordmark logo, the sidebar shows the brand icon instead of the AI Prism logo.

### Deploy notes

- No migration: the identity lives in `ai_prism.app_settings` (key `ui_branding`), under the
  existing RLS (read by every authenticated user, write by admin only), and each change generates
  `branding.update` / `branding.reset` in `admin_audit`.
