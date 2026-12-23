import { sanitizeDsHtml } from '../domains/branding/sanitizeDsHtml.ts'
import { attachDsStylesheet } from '../domains/branding/dsStylesheet.ts'
import { withTx } from './pool.ts'
import type { DbClient, Ident } from './pool.ts'
import type { DeckTemplate } from '../../shared/deckTheme.js'
import { legacyLogosFromMarks } from '../../shared/logoMarks.ts'
import type { LogoMark, LogoMarkInput } from '../../shared/logoMarks.ts'
import { actorHash, recordAdminAction } from '../audit.ts'
import type { Id, Row } from './_internal.ts'

// Seeded the first time a user opens their (until-then-empty) template
// collection — pulled straight from the Databricks brand system (Navy/Lava/
// Coral/Oat, DM Sans) so Settings never starts as a blank slate and doubles
// as a concrete "design system" example.
const DATABRICKS_PRESET = {
  name: 'Databricks Corporate',
  primaryColor: '#1B3139',
  secondaryColor: '#FF5F46',
  accentColor: '#FF3621',
  backgroundColor: '#F9F7F4',
  headingFont: 'DM Sans',
  bodyFont: 'DM Sans',
  styleNotes:
    'Tom confiante e direto, como um colega experiente, não um vendedor. Frases curtas, sentence case (nunca Title Case), sem emojis. Fundos quentes (oat), acentos em coral/lava — nunca gradientes azul/roxo de SaaS genérico.',
}

// Extract a lean, self-contained "first slide" from a Templates-group specimen
// for the Settings grid thumbnail. A template card is a whole multi-slide deck
// (a <deck-stage> web component wrapping N <div class="slide">…</div>), often
// hundreds of KB with an inline runtime + external <script src> that 404s in a
// srcdoc. The grid only needs slide 1 as a static picture — so we keep the
// document's <style> blocks (layout + brand type) and the FIRST `.slide`
// element, drop every <script> (a plain div needs no runtime), strip embedded
// webfonts (the token CSS re-declares them from fontAssets) and squeeze
// whitespace. Result is a few tens of KB that renders slide 1 exactly.
// Returns '' when there's no recognizable slide (caller falls back to the
// branded placeholder). Hard cap as a backstop against pathological input.
const PREVIEW_CARD_CAP = 120_000
export function extractFirstTemplateSlide(html: unknown): string {
  if (typeof html !== 'string' || !html) return ''
  const styles = (html.match(/<style[^>]*>[\s\S]*?<\/style>/gi) || []).join('')
  // first element with a `slide` class — scan balanced <div> depth from its start
  const start = /<div[^>]*class="[^"]*\bslide\b[^"]*"[^>]*>/i.exec(html)
  if (!start) return ''
  const i = start.index
  let depth = 0
  let j = i
  const n = html.length
  for (; j < n; ) {
    if (html.startsWith('<div', j)) {
      depth++
      const gt = html.indexOf('>', j)
      if (gt < 0) break
      j = gt + 1
    } else if (html.startsWith('</div>', j)) {
      depth--
      j += 6
      if (depth === 0) break
    } else {
      j++
    }
  }
  const slide = html.slice(i, j)
  if (!slide) return ''
  // The DS's base typography targets the <section> the <deck-stage> component
  // wraps each slide in (e.g. `section{font-family:var(--font-sans)}`). We pull
  // the bare `.slide` div out of that component, so wrap it back in a <section>
  // — otherwise those inherited rules (font included) never match and the slide
  // falls back to the browser default serif.
  let out = `<!doctype html><html><head><meta charset="utf-8">${styles}<style>html,body{margin:0;padding:0;width:1280px;height:720px;overflow:hidden}section,.slide{width:1280px;height:720px;box-sizing:border-box}</style></head><body><section>${slide}</section></body></html>`
  out = out
    // embedded webfonts: redundant with the injected token CSS in the preview
    .replace(/data:(?:font|application)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '')
    // very large base64 rasters (rare full-bleed photos) → light neutral swatch;
    // small SVGs (logo, nodal motif) stay so the cover still reads as the brand
    .replace(/data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]{4000,}/gi,
      'data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22><rect width=%221%22 height=%221%22 fill=%22%23e6e6e6%22/></svg>')
    .replace(/>\s+</g, '><')
    .replace(/\s{2,}/g, ' ')
    .trim()
  // last, so nothing after it can reintroduce markup: drops <script> (any end-tag
  // spelling), on* handlers, javascript: URLs and embedding elements
  out = sanitizeDsHtml(out)
  if (out.length > PREVIEW_CARD_CAP) return ''
  return out
}

type Template = {
  id: string
  scope: 'global' | 'user'
  name: string
  primaryColor: string
  secondaryColor: string
  accentColor: string
  backgroundColor: string
  headingFont: string
  bodyFont: string
  logoDataUrl: string
  styleNotes: string
  iconAssets: NonNullable<DeckTemplate['iconAssets']>
  previewSlides: unknown[]
  coverPlateDataUrl: string
  minedStyle: DeckTemplate['minedStyle']
  logoLightDataUrl: string
  /** Logos the admin marked among the uploaded assets; null = never curated (readers fall back to the guessed fields above). */
  logoMarks: LogoMark[] | null
  readme: string
  brandRules: string
  palette: { varName?: string | null; value?: string | null }[]
  fontAssets: { family?: string; [k: string]: unknown }[]
  dsCards: { html?: string; title?: string; group?: string }[]
  dsCardsMeta?: unknown[]
  /** render-cut rows only: the <style> blocks of the Slides/Templates specimens (the input of deriveDsStylesheet), never the whole cards */
  dsStyleCards?: { group?: string; html?: string }[]
  /** the DS's own slide CSS, derived from the specimens (server/dsStylesheet.ts); null when the design system has none */
  dsCss?: string | null
  dsCssHash?: string | null
  hasDsCards?: boolean
  hasReadme?: boolean
  previewCardHtml?: string
  isSelected: boolean
  /** the admin-chosen default among the global design systems (users with no selection start on it) */
  isDefault?: boolean
  /** the caller owns the row (the owner keeps editing a global design system); never carries the owner's address */
  isOwner?: boolean
}

/** The fields a route hands over to create or update a design system. */
type TemplateInput = {
  name?: string | null
  primaryColor?: string | null
  secondaryColor?: string | null
  accentColor?: string | null
  backgroundColor?: string | null
  headingFont?: string | null
  bodyFont?: string | null
  logoDataUrl?: string | null
  styleNotes?: string | null
  iconAssets?: unknown[]
  previewSlides?: unknown[]
  coverPlateDataUrl?: string | null
  minedStyle?: unknown
  logoLightDataUrl?: string | null
  readme?: string | null
  brandRules?: string | null
  palette?: unknown[]
  fontAssets?: unknown[]
  dsCards?: unknown[]
}

function rowToTemplate(x: Row): Template {
  return {
    id: String(x.id),
    scope: x.scope === 'global' ? 'global' : 'user',
    name: x.name || '',
    primaryColor: x.primary_color || '',
    secondaryColor: x.secondary_color || '',
    accentColor: x.accent_color || '',
    backgroundColor: x.background_color || '',
    headingFont: x.heading_font || '',
    bodyFont: x.body_font || '',
    logoDataUrl: x.logo_data_url || '',
    styleNotes: x.style_notes || '',
    iconAssets: x.icon_assets || [],
    previewSlides: x.preview_slides || [],
    coverPlateDataUrl: x.cover_plate_data_url || '',
    minedStyle: x.mined_style || null,
    logoLightDataUrl: x.logo_light_data_url || '',
    logoMarks: Array.isArray(x.logo_marks) ? x.logo_marks : null,
    readme: x.readme || '',
    brandRules: x.brand_rules || '',
    palette: x.palette || [],
    fontAssets: x.font_assets || [],
    dsCards: x.ds_cards || [],
    // lightweight specimen metadata (group/title/description) for the
    // generation composition brief — present on list/render-cut rows that
    // don't ship the full ds_cards HTML
    ...(x.ds_cards_meta !== undefined ? { dsCardsMeta: x.ds_cards_meta || [] } : {}),
    ...(x.ds_style_cards !== undefined ? { dsStyleCards: x.ds_style_cards || [] } : {}),
    // list rows carry has-flags instead of the payloads (TEMPLATE_LIST_SELECT)
    ...(x.has_ds_cards !== undefined ? { hasDsCards: !!x.has_ds_cards, hasReadme: !!x.has_readme } : {}),
    // first Templates deck's first slide (extracted + lean) for the grid thumbnail (list rows only)
    ...(x.preview_card_html !== undefined ? { previewCardHtml: extractFirstTemplateSlide(x.preview_card_html) } : {}),
    // selection lives in user_template_selection (selected_by_user computed
    // via LEFT JOIN); rows fetched without the join fall back to the legacy flag
    isSelected: x.selected_by_user !== undefined ? !!x.selected_by_user : !!x.is_selected,
  }
}

// visibility + per-user selection in one shot: the caller sees their own rows
// plus every global row, with isSelected computed from their selection row
const TEMPLATE_SELECT = `
  SELECT t.*, (s.template_id IS NOT NULL) AS selected_by_user
  FROM deck_templates t
  LEFT JOIN user_template_selection s ON s.user_email = $1 AND s.template_id = t.id`

// list path: same visibility join, but the viewer-only payloads (ds_cards
// specimen HTML, readme) never leave the database — a mined design system
// carries MBs of them per row, and the list is fetched on every Studio and
// Settings open. Shipped as has-flags so the grid can still advertise them.
// renderAssets additionally cuts icon_assets in SQL to the kinds the painters
// resolve (icon/image slide refs, illustration theme art) — the backgrounds/
// lockups of a mined bundle are Settings-grid-only and dominate the row size.
const RENDER_ASSET_KINDS_SQL = `
  (SELECT COALESCE(jsonb_agg(e.a ORDER BY e.ord), '[]'::jsonb)
     FROM jsonb_array_elements(t.icon_assets) WITH ORDINALITY AS e(a, ord)
    WHERE (e.a->>'kind') IS NULL OR (e.a->>'kind') IN ('icon', 'image', 'illustration'))`
// Every list row (render cut or not) also carries, per Slides/Templates specimen, ONLY its <style> blocks (tag included, so data-ds-href survives): deriveDsStylesheet turns them
// into the DS stylesheet the slide document loads (v2). The heavy specimen HTML never leaves the database.
const DS_STYLE_CARDS_SQL = `
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('group', c->>'group', 'html', sty.h) ORDER BY e.ord), '[]'::jsonb)
     FROM jsonb_array_elements(t.ds_cards) WITH ORDINALITY AS e(c, ord)
    CROSS JOIN LATERAL (SELECT COALESCE(string_agg(m[1], ''), '') AS h
                          FROM regexp_matches(e.c->>'html', '(<style[^>]*?>.*?</style>)', 'gi') AS m) sty
    WHERE lower(e.c->>'group') IN ('slides', 'templates') AND sty.h <> '')`
const templateListSelect = (renderAssets: boolean): string => `
  SELECT t.id, t.user_email, t.scope, t.name, t.primary_color, t.secondary_color,
         t.accent_color, t.background_color, t.heading_font, t.body_font,
         t.logo_data_url, t.style_notes,
         ${renderAssets ? RENDER_ASSET_KINDS_SQL : 't.icon_assets'} AS icon_assets,
         t.preview_slides,
         t.cover_plate_data_url, t.mined_style, t.logo_light_data_url, t.logo_marks,
         t.brand_rules, t.palette, t.font_assets, t.is_selected, t.created_at,
         (COALESCE(jsonb_array_length(t.ds_cards), 0) > 0) AS has_ds_cards,
         -- lightweight metadata of the bundle's component/slide specimens
         -- (group/title/description only — the heavy self-contained HTML is
         -- stripped). Feeds the deck generator's composition brief so it can
         -- learn THIS design system's own slide vocabulary; cheap enough to
         -- always ship (KBs, not the MBs of inlined HTML).
         (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'group', c->>'group', 'title', c->>'title', 'description', c->>'description')), '[]'::jsonb)
            FROM jsonb_array_elements(t.ds_cards) AS c) AS ds_cards_meta,
         -- The FIRST deck in the Templates section for the Settings grid
         -- thumbnail (the preview renderer, restored after the semantic-tree
         -- engine was removed). 'Templates' is the group our importer assigns to
         -- every multi-slide template deck (dsImport.js), regardless of the DS's
         -- own naming — so this is positional ("first template deck"), not
         -- name-matched. extractFirstTemplateSlide (rowToTemplate) pulls just its
         -- first slide + styles so the payload stays small.
         (SELECT c->>'html'
            FROM jsonb_array_elements(t.ds_cards) WITH ORDINALITY AS e(c, ord)
           WHERE c->>'html' IS NOT NULL AND c->>'group' = 'Templates'
           ORDER BY ord
           LIMIT 1) AS preview_card_html,
         (COALESCE(length(t.readme), 0) > 0) AS has_readme,
         ${DS_STYLE_CARDS_SQL} AS ds_style_cards,
         (s.template_id IS NOT NULL) AS selected_by_user
  FROM deck_templates t
  LEFT JOIN user_template_selection s ON s.user_email = $1 AND s.template_id = t.id`

// The heavy bundle payloads only matter to specific consumers (viewer,
// preview font loading) — list endpoints strip them so the Settings grid
// isn't shipping tens of MB of fonts/cards per template row.
export function templateSummary<T extends { dsCards?: unknown[]; fontAssets?: unknown; readme?: string; hasDsCards?: boolean; hasReadme?: boolean }>(t: T) {
  const { dsCards, fontAssets, readme, ...rest } = t
  return {
    ...rest,
    // list rows never fetched the payloads — trust their precomputed flags
    hasDsCards: rest.hasDsCards ?? !!dsCards?.length,
    hasReadme: rest.hasReadme ?? !!readme,
    fontAssets, // fonts stay: DeckSlidePreview loads them for brand-true previews
  }
}

// app_settings key (jsonb string): which global design system users with no selection of their own start on
const DEFAULT_DECK_TEMPLATE_KEY = 'default_deck_template_id'

// A design system that stops being global (made personal, or deleted) stops being the default too, so promoting it again
// later never silently revives an old choice. Needs the admin flag on the transaction (app_settings and admin_audit are
// admin-written): deleteDeckTemplate raises it around this call for an owner.
//
// ONE LOCK ORDER for every operation on the default (assign, demote, delete): the app_settings row FIRST, the design-system
// row SECOND. Never the other way round, or an assignment and a deletion of the same design system deadlock (HTTP 500).
// `lockDefaultSetting` takes the first lock; `dropDefaultIfIs` is the conditional clear (and its audit row).
async function dropDefaultIfIs(c: DbClient, userEmail: Ident, id: Id): Promise<void> {
  const r = await c.query(`DELETE FROM app_settings WHERE key = $1 AND value = to_jsonb($2::text) RETURNING key`, [DEFAULT_DECK_TEMPLATE_KEY, String(id)])
  if (r.rows.length) await recordAdminAction(c, userEmail, { action: 'template.default', target: 'app_settings', details: { id: null, because: `deck_template:${id}` } })
}
// Row lock on the setting when it exists (an absent row has nothing to lock, and a concurrent assignment's uncommitted insert is
// invisible to the later clear, so that case cannot wait on anyone either).
async function lockDefaultSetting(c: DbClient): Promise<void> {
  await c.query(`SELECT 1 FROM app_settings WHERE key = $1 FOR UPDATE`, [DEFAULT_DECK_TEMPLATE_KEY])
}
// The default clear for a design system that leaves the global set: setting lock first, the clear before the row change (waits
// for an in-flight assignment) and again after it (catches one that committed in between), both under the same lock order.
async function clearDefaultFor(c: DbClient, userEmail: Ident, id: Id): Promise<void> {
  await dropDefaultIfIs(c, userEmail, id)
  await lockDefaultSetting(c)
}

export async function listDeckTemplates(userEmail: Ident, userToken: Ident, { renderAssets = false }: { renderAssets?: boolean } = {}): Promise<Template[]> {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const list = `${templateListSelect(renderAssets)}
      WHERE t.user_email = $1 OR t.scope = 'global'
      ORDER BY (t.scope = 'global') DESC, t.created_at ASC, t.id ASC`
    let r = await c.query(list, [userEmail])
    // seed the Databricks preset only for a user with no personal templates
    // AND no org-wide (global) template to fall back on — once an admin
    // publishes a global design system, new users start from that instead
    if (!r.rows.length) {
      const ins = await c.query(
        `INSERT INTO deck_templates
           (user_email, name, primary_color, secondary_color, accent_color, background_color, heading_font, body_font, style_notes, is_selected)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true) RETURNING id`,
        [
          userEmail,
          DATABRICKS_PRESET.name,
          DATABRICKS_PRESET.primaryColor,
          DATABRICKS_PRESET.secondaryColor,
          DATABRICKS_PRESET.accentColor,
          DATABRICKS_PRESET.backgroundColor,
          DATABRICKS_PRESET.headingFont,
          DATABRICKS_PRESET.bodyFont,
          DATABRICKS_PRESET.styleNotes,
        ]
      )
      await c.query(
        `INSERT INTO user_template_selection (user_email, template_id) VALUES ($1, $2)
         ON CONFLICT (user_email) DO NOTHING`,
        [userEmail, ins.rows[0].id]
      )
      r = await c.query(list, [userEmail])
    }
    const rows = r.rows.map(rowToTemplate) as Template[]
    rows.forEach((t, i) => { t.isOwner = r.rows[i].user_email === userEmail })
    // the admin default only counts while it still points at a visible GLOBAL row: deleted or made personal, it is ignored
    const stored = (await c.query(`SELECT value FROM app_settings WHERE key = $1`, [DEFAULT_DECK_TEMPLATE_KEY])).rows[0]?.value
    const defaultId = typeof stored === 'string' || typeof stored === 'number' ? String(stored) : ''
    for (const t of rows) t.isDefault = !!defaultId && t.scope === 'global' && String(t.id) === defaultId
    // no selection row (fresh user with globals only, or their selection cascaded away with a deleted template) → the
    // admin default; with none, the first visible acts as selected. An explicit selection always wins (it is a row above).
    if (rows.length && !rows.some((t) => t.isSelected)) {
      const at = Math.max(0, rows.findIndex((t) => t.isDefault))
      rows[at] = { ...(rows[at] as Template), isSelected: true }
    }
    return rows
  })
}

// Every consumer of the *selected* template (generation prompt, PPTX export,
// the /selected render endpoint) only resolves icon/image/illustration assets,
// so this always takes the render cut — the full asset library stays behind
// the list/detail endpoints for the Settings grid.
// The selected template is read on the hot path of EVERY chat turn, but its
// heavy render-cut payload (preview_slides/palette/font_assets/mined_style/
// cover plate — can be MBs of jsonb) changes only when the user edits/selects/
// deletes a template. So memoize it per user with a short TTL and invalidate
// explicitly on writes. TTL is a backstop for cross-process edits (this app can
// run multiple replicas); the explicit bump covers same-process edits instantly.
const SELECTED_TEMPLATE_TTL_MS = 60 * 1000
const selectedTemplateCache = new Map<Ident, { ts: number; template: Template | null }>() // email -> { ts, template }

// Bumped by every template write (create/update/select/delete/scope) so the
// next hot-path read re-fetches instead of serving a stale bundle.
export function invalidateSelectedTemplate(userEmail?: Ident): void {
  if (userEmail) selectedTemplateCache.delete(userEmail)
  else selectedTemplateCache.clear()
}

function withDsStylesheet(t: Template): Template {
  const { dsStyleCards, ...rest } = t
  const out = attachDsStylesheet({ ...rest, dsCards: dsStyleCards || rest.dsCards })
  return { ...rest, dsCss: out.dsCss, dsCssHash: out.dsCssHash }
}

export async function getSelectedDeckTemplate(userEmail: Ident, userToken: Ident) {
  const hit = selectedTemplateCache.get(userEmail)
  if (hit && Date.now() - hit.ts < SELECTED_TEMPLATE_TTL_MS) return hit.template
  const templates = await listDeckTemplates(userEmail, userToken, { renderAssets: true })
  const picked = templates.find((t) => t.isSelected) || templates[0] || null
  // the DS's own slide CSS rides on the render bundle (memoized per design system); the style blocks it came from do not
  const template = picked ? withDsStylesheet(picked) : null
  selectedTemplateCache.set(userEmail, { ts: Date.now(), template })
  return template
}

export async function createDeckTemplate(userEmail: Ident, userToken: Ident, tpl: TemplateInput) {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const existing = await c.query(`SELECT COUNT(*)::int AS n FROM deck_templates WHERE user_email = $1`, [
      userEmail,
    ])
    const isFirst = existing.rows[0].n === 0 // first PERSONAL template
    const r = await c.query(
      `INSERT INTO deck_templates
         (user_email, name, primary_color, secondary_color, accent_color, background_color, heading_font, body_font, logo_data_url, style_notes, icon_assets, preview_slides, cover_plate_data_url, mined_style, logo_light_data_url, readme, brand_rules, palette, font_assets, ds_cards, is_selected)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) RETURNING *`,
      [
        userEmail,
        tpl.name || null,
        tpl.primaryColor || null,
        tpl.secondaryColor || null,
        tpl.accentColor || null,
        tpl.backgroundColor || null,
        tpl.headingFont || null,
        tpl.bodyFont || null,
        tpl.logoDataUrl || null,
        tpl.styleNotes || null,
        JSON.stringify(tpl.iconAssets || []),
        JSON.stringify(tpl.previewSlides || []),
        tpl.coverPlateDataUrl || null,
        tpl.minedStyle ? JSON.stringify(tpl.minedStyle) : null,
        tpl.logoLightDataUrl || null,
        tpl.readme || null,
        tpl.brandRules || null,
        JSON.stringify(tpl.palette || []),
        JSON.stringify(tpl.fontAssets || []),
        JSON.stringify(tpl.dsCards || []),
        isFirst,
      ]
    )
    // becomes the selection only when the user hasn't selected anything yet
    // (e.g. they may already be using a global template)
    const sel = await c.query(
      `INSERT INTO user_template_selection (user_email, template_id) VALUES ($1, $2)
       ON CONFLICT (user_email) DO NOTHING RETURNING template_id`,
      [userEmail, r.rows[0].id]
    )
    return rowToTemplate({ ...r.rows[0], selected_by_user: sel.rows.length > 0 })
  })
}

// Bundle-heavy columns (readme/palette/font_assets/ds_cards/logo_light) are
// only rewritten when the caller actually sends them — the Settings form
// edits identity fields off a SUMMARY row (see templateSummary) and must not
// blank out payloads it never loaded.
export async function updateDeckTemplate(userEmail: Ident, userToken: Ident, id: Id, tpl: TemplateInput, isAdmin = false) {
  // a global edit affects every user's hot-path read, so clear the whole cache
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `UPDATE deck_templates SET
         name = $1, primary_color = $2, secondary_color = $3, accent_color = $4, background_color = $5,
         heading_font = $6, body_font = $7, logo_data_url = $8, style_notes = $9,
         -- replacing the main logo in the form drops the curated marks: the file the user just chose is the new truth
         logo_marks = CASE WHEN logo_data_url IS DISTINCT FROM $8::text THEN NULL ELSE logo_marks END,
         icon_assets = $10, preview_slides = $11, cover_plate_data_url = $12, mined_style = $13,
         logo_light_data_url = COALESCE($14, logo_light_data_url),
         readme = COALESCE($15, readme),
         brand_rules = COALESCE($16, brand_rules),
         palette = COALESCE($17, palette),
         font_assets = COALESCE($18, font_assets),
         ds_cards = COALESCE($19, ds_cards),
         updated_at = NOW()
       WHERE id = $20 AND (user_email = $21 OR (scope = 'global' AND $22)) RETURNING id, scope`,
      [
        tpl.name || null,
        tpl.primaryColor || null,
        tpl.secondaryColor || null,
        tpl.accentColor || null,
        tpl.backgroundColor || null,
        tpl.headingFont || null,
        tpl.bodyFont || null,
        tpl.logoDataUrl || null,
        tpl.styleNotes || null,
        JSON.stringify(tpl.iconAssets || []),
        JSON.stringify(tpl.previewSlides || []),
        tpl.coverPlateDataUrl || null,
        tpl.minedStyle ? JSON.stringify(tpl.minedStyle) : null,
        tpl.logoLightDataUrl !== undefined ? tpl.logoLightDataUrl || '' : null,
        tpl.readme !== undefined ? tpl.readme || '' : null,
        tpl.brandRules !== undefined ? tpl.brandRules || '' : null,
        tpl.palette !== undefined ? JSON.stringify(tpl.palette || []) : null,
        tpl.fontAssets !== undefined ? JSON.stringify(tpl.fontAssets || []) : null,
        tpl.dsCards !== undefined ? JSON.stringify(tpl.dsCards || []) : null,
        id,
        userEmail,
        isAdmin,
      ]
    )
    // an edit of an org-wide (global) template is an admin action: audited in this transaction
    if (r.rows[0]?.scope === 'global' && isAdmin === true) {
      await recordAdminAction(c, userEmail, { action: 'template.update', target: `deck_template:${id}`, details: { name: tpl.name || null } })
    }
    return r.rows.length > 0
  }, { admin: isAdmin === true })
}

// Marks which of a design system's uploaded assets are brand logos (and which variant). Only the owner, or a global admin
// on a global row, may change them (the same WHERE as updateDeckTemplate; RLS backs it). The data URL is copied from the
// stored asset on the server, so a client can never inject art that was not uploaded. The older logo columns are kept in
// step so every legacy reader keeps working. Returns false when the caller may not edit the row; throws on an unknown asset.
export async function setDeckTemplateLogoMarks(userEmail: Ident, userToken: Ident, id: Id, marks: LogoMarkInput[], isAdmin = false) {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const cur = await c.query(
      `SELECT scope, icon_assets, logo_data_url, logo_light_data_url FROM deck_templates
        WHERE id = $1 AND (user_email = $2 OR (scope = 'global' AND $3)) FOR UPDATE`,
      [id, userEmail, isAdmin]
    )
    if (!cur.rows.length) return false
    const row = cur.rows[0]
    // the importer's guesses stay selectable as the initial suggestion, under their legacy ids
    const urlById = new Map<string, string>()
    if (row.logo_data_url) urlById.set('logo', row.logo_data_url)
    if (row.logo_light_data_url) urlById.set('logo-light', row.logo_light_data_url)
    for (const a of row.icon_assets || []) if (a?.id != null && typeof a.dataUrl === 'string') urlById.set(String(a.id), a.dataUrl)
    // a guessed logo (`logo` / `logo-light`) is the same bytes as an uploaded asset: keep that asset's id so the logo list
    // and the asset tiles share one identity
    const uploadedByBytes = new Map<string, string>()
    for (const a of row.icon_assets || []) if (a?.id != null && typeof a.dataUrl === 'string' && !uploadedByBytes.has(a.dataUrl)) uploadedByBytes.set(a.dataUrl, String(a.id))
    const resolved: LogoMark[] = marks.map((m) => {
      const dataUrl = urlById.get(m.assetId)
      if (!dataUrl) throw Object.assign(new Error(`ativo desconhecido: ${m.assetId}`), { status: 400 })
      const assetId = (m.assetId === 'logo' || m.assetId === 'logo-light') && uploadedByBytes.get(dataUrl) || m.assetId
      return { id: `logo:${assetId}`, assetId, variant: m.variant, label: m.label, dataUrl }
    })
    const legacy = legacyLogosFromMarks(resolved)
    await c.query(
      `UPDATE deck_templates SET logo_marks = $1, logo_data_url = $2, logo_light_data_url = $3, updated_at = NOW() WHERE id = $4`,
      [JSON.stringify(resolved), legacy.logoDataUrl || null, legacy.logoLightDataUrl || null, id]
    )
    if (row.scope === 'global' && isAdmin === true) {
      await recordAdminAction(c, userEmail, { action: 'template.update', target: `deck_template:${id}`, details: { logoMarks: resolved.length } })
    }
    return true
  }, { admin: isAdmin === true })
}

export async function getDeckTemplate(userEmail: Ident, userToken: Ident, id: Id) {
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const r = await c.query(
      `${TEMPLATE_SELECT} WHERE t.id = $2 AND (t.user_email = $1 OR t.scope = 'global')`,
      [userEmail, id]
    )
    return r.rows.length ? rowToTemplate(r.rows[0]) : null
  })
}

export async function selectDeckTemplate(userEmail: Ident, userToken: Ident, id: Id) {
  invalidateSelectedTemplate(userEmail)
  return withTx(userEmail, userToken, async (c: DbClient) => {
    const visible = await c.query(
      `SELECT 1 FROM deck_templates WHERE id = $1 AND (user_email = $2 OR scope = 'global')`,
      [id, userEmail]
    )
    if (!visible.rows.length) return false
    await c.query(
      `INSERT INTO user_template_selection (user_email, template_id) VALUES ($1, $2)
       ON CONFLICT (user_email) DO UPDATE SET template_id = EXCLUDED.template_id, updated_at = NOW()`,
      [userEmail, id]
    )
    return true
  })
}

// admins may edit/delete global rows; everyone else only their own — the
// route computes isAdmin (authz.js) and the SQL mirrors it so a route bug
// can never silently cross-write another user's template
export async function deleteDeckTemplate(userEmail: Ident, userToken: Ident, id: Id, isAdmin = false) {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // who may delete: the owner, or an admin on a global row (the same WHERE as the DELETE; looked at without a lock)
    const vis = await c.query(`SELECT scope FROM deck_templates WHERE id = $1 AND (user_email = $2 OR (scope = 'global' AND $3))`, [id, userEmail, isAdmin])
    if (!vis.rows.length) return false
    const global = vis.rows[0].scope === 'global'
    // the default setting and its audit rows are admin-written: raise the flag for the setting work only, for an owner too
    // (every successful deletion of the default design system clears and audits it, whoever deletes), then put it back
    const flag = (on: boolean) => c.query(`SELECT set_config('app.is_admin', $1, true)`, [on ? 'on' : 'off'])
    if (global) {
      await flag(true)
      await clearDefaultFor(c, userEmail, id) // setting first, then the row: the one lock order
      await flag(isAdmin === true)
    }
    const r = await c.query(
      `DELETE FROM deck_templates
       WHERE id = $1 AND (user_email = $2 OR (scope = 'global' AND $3)) RETURNING id, scope, name`,
      [id, userEmail, isAdmin]
    )
    if (r.rows[0]?.scope === 'global') {
      await flag(true)
      await recordAdminAction(c, userEmail, { action: 'template.delete', target: `deck_template:${id}`, details: { name: r.rows[0].name || null } })
      await dropDefaultIfIs(c, userEmail, id) // an assignment that committed between the two statements
      await flag(isAdmin === true)
    }
    return r.rows.length > 0
  }, { admin: isAdmin === true })
}

export async function setDeckTemplateScope(userEmail: Ident, userToken: Ident, id: Id, scope: string, { admin = false }: { admin?: boolean } = {}) {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    // The default is cleared before AND after the update, setting lock first (the one lock order, see dropDefaultIfIs): before,
    // so this transaction waits for an in-flight assignment; after, because one that committed while the row update waited for
    // its share lock is only visible to a later statement. Never leaves a stale default behind.
    if (scope !== 'global') await clearDefaultFor(c, userEmail, id)
    // demoting a global row hands ownership to the acting admin so it doesn't
    // become an orphan visible to nobody
    const r = await c.query(
      `UPDATE deck_templates
       SET scope = $1, user_email = CASE WHEN $1 = 'user' THEN $2 ELSE user_email END, updated_at = NOW()
       WHERE id = $3 AND (user_email = $2 OR scope = 'global') RETURNING id`,
      [scope, userEmail, id]
    )
    if (r.rows.length) await recordAdminAction(c, userEmail, { action: 'template.scope', target: `deck_template:${id}`, details: { scope } })
    if (r.rows.length && scope !== 'global') await dropDefaultIfIs(c, userEmail, id)
    return r.rows.length > 0
  }, { admin })
}

// Admin: the global design system users with no selection of their own start on. `null` clears it. Only a global row can be the
// default (false otherwise). Written with its audit row in one transaction.
class DefaultNoLongerGlobal extends Error {}

export async function setDefaultDeckTemplate(userEmail: Ident, userToken: Ident, id: Id | null): Promise<boolean> {
  invalidateSelectedTemplate()
  return withTx(userEmail, userToken, async (c: DbClient) => {
    if (id === null) {
      await c.query(`DELETE FROM app_settings WHERE key = $1`, [DEFAULT_DECK_TEMPLATE_KEY])
      await recordAdminAction(c, userEmail, { action: 'template.default', target: 'app_settings', details: { id: null } })
      return true
    }
    if (!/^\d{1,18}$/.test(String(id))) return false
    const ok = await c.query(`SELECT 1 FROM deck_templates WHERE id = $1 AND scope = 'global'`, [String(id)])
    if (!ok.rows.length) return false
    await c.query(
      `INSERT INTO app_settings (key, value, updated_by_hash, updated_at) VALUES ($1, to_jsonb($2::text), $3, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_hash = EXCLUDED.updated_by_hash, updated_at = NOW()`,
      [DEFAULT_DECK_TEMPLATE_KEY, String(id), actorHash(userEmail)]
    )
    // Serialize with a concurrent demotion / deletion of the same row: take a share lock on it AFTER the write (same lock order
    // as the demotion: the setting first, then the row). If the row stopped being global meanwhile, the write rolls back; if a
    // demotion has not committed yet it waits for this transaction and then clears what it finds. Either way a demoted design
    // system never keeps (or regains) the default.
    const still = await c.query(`SELECT 1 FROM deck_templates WHERE id = $1 AND scope = 'global' FOR SHARE`, [String(id)])
    if (!still.rows.length) throw new DefaultNoLongerGlobal()
    await recordAdminAction(c, userEmail, { action: 'template.default', target: `deck_template:${id}`, details: {} })
    return true
  }, { admin: true }).catch((e: unknown) => {
    if (e instanceof DefaultNoLongerGlobal) return false
    throw e
  })
}

// ---- app admins (authz.js resolves owner/groups on top of these rows) -------
