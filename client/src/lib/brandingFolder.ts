// Client-side brand folder / files / zip / .pptx collector for the AI Branding
// Agent. Extracts text token files (CSS, JSON, Markdown, Tailwind configs),
// mines .pptx brand decks via pptxMining.ts, and converts/downscales logo and
// visual reference assets into compact data: URLs before POSTing to
// /api/admin/branding/extract-folder.

import { extractFromFiles } from './pptxMining.ts'

export interface CollectedTextFile {
  path: string
  content: string
}

export interface CollectedAssetFile {
  path: string
  name: string
  dataUrl: string
  hint?: string
}

export interface FolderExtractPayload {
  folderName: string
  files: CollectedTextFile[]
  assets: CollectedAssetFile[]
  pptxSummary: {
    name?: string
    primaryColor?: string
    secondaryColor?: string
    accentColor?: string
    backgroundColor?: string
    headingFont?: string
    bodyFont?: string
  } | null
  stats: {
    totalFilesScanned: number
    textFilesCollected: number
    assetsCollected: number
    pptxMined: boolean
  }
}

const TEXT_EXT_RE = /\.(css|scss|less|json|md|txt|html|htm|js|cjs|mjs|ts|yaml|yml)$/i
const IMAGE_EXT_RE = /\.(svg|png|jpe?g|webp|gif|ico)$/i
const IGNORE_PATH_RE = /(?:^|\/)(?:node_modules|\.git|__MACOSX|\.DS_Store|dist|build|\.next)\b/i

const MAX_TEXT_FILES = 30
const MAX_TEXT_CHARS_PER_FILE = 45_000
const MAX_ASSETS = 10
const MAX_ASSET_DATAURL_CHARS = 320_000

function fileToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'))
    reader.readAsDataURL(blob)
  })
}

async function downscaleRasterIfNeeded(dataUrl: string, maxDim = 960): Promise<string> {
  if (!dataUrl.startsWith('data:image/') || dataUrl.startsWith('data:image/svg') || dataUrl.startsWith('data:image/x-icon')) {
    return dataUrl
  }
  if (dataUrl.length <= MAX_ASSET_DATAURL_CHARS) return dataUrl
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = reject
      el.src = dataUrl
    })
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1))
    const w = Math.max(1, Math.round(img.width * scale))
    const h = Math.max(1, Math.round(img.height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return dataUrl
    ctx.drawImage(img, 0, 0, w, h)
    // Try PNG first (preserves transparency for logos); fall back to WebP/JPEG if still large
    const png = canvas.toDataURL('image/png')
    if (png.length <= MAX_ASSET_DATAURL_CHARS) return png
    const webp = canvas.toDataURL('image/webp', 0.85)
    if (webp.length <= MAX_ASSET_DATAURL_CHARS) return webp
    return canvas.toDataURL('image/jpeg', 0.82)
  } catch {
    return dataUrl
  }
}

function assetPriority(path: string): number {
  const s = path.toLowerCase()
  let score = 10
  if (/(?:logo|brand|wordmark|lockup|marca)/i.test(s)) score += 60
  if (/\.svg$/i.test(s)) score += 20
  if (/(?:favicon|icon|mark|symbol)/i.test(s)) score += 35
  if (/(?:white|dark|light|negativ|color)/i.test(s)) score += 10
  if (/(?:screenshot|preview|home|screen|mock)/i.test(s)) score += 15
  if (/(?:bg|background|photo|hero-bg|banner|stock)/i.test(s)) score -= 25
  return score
}

function textPriority(path: string): number {
  const s = path.toLowerCase()
  if (/(?:_ds_manifest|tokens|theme|colors|brand|variables|palette)/i.test(s)) return 100
  if (/readme\.md$/i.test(s)) return 90
  if (/tailwind\.config/i.test(s)) return 85
  if (/\.(css|scss)$/i.test(s)) return 70
  if (/\.json$/i.test(s)) return 50
  if (/\.(md|txt)$/i.test(s)) return 40
  return 15
}

interface RawEntry {
  path: string
  name: string
  readText: () => Promise<string>
  readDataUrl: () => Promise<string>
  rawFile?: File
}

async function flattenEntries(inputFiles: File[]): Promise<{ folderName: string; entries: RawEntry[] }> {
  const entries: RawEntry[] = []
  let folderName = ''

  for (const file of inputFiles) {
    const rel = ((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name).replace(/\\/g, '/')
    if (IGNORE_PATH_RE.test(rel)) continue
    if (!folderName && rel.includes('/')) folderName = rel.split('/')[0] || ''

    if (/\.zip$/i.test(file.name)) {
      if (!folderName) folderName = file.name.replace(/\.zip$/i, '')
      const JSZip = (await import('jszip')).default
      const zip = await JSZip.loadAsync(file)
      for (const [zipPath, entry] of Object.entries(zip.files)) {
        if (entry.dir || IGNORE_PATH_RE.test(zipPath)) continue
        const name = zipPath.split('/').pop() || zipPath
        entries.push({
          path: zipPath,
          name,
          readText: () => entry.async('text'),
          readDataUrl: async () => {
            const ext = (name.split('.').pop() || '').toLowerCase()
            const mime =
              ext === 'svg' ? 'image/svg+xml'
              : ext === 'png' ? 'image/png'
              : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
              : ext === 'webp' ? 'image/webp'
              : ext === 'gif' ? 'image/gif'
              : ext === 'ico' ? 'image/x-icon'
              : 'application/octet-stream'
            const b64 = await entry.async('base64')
            return `data:${mime};base64,${b64}`
          },
        })
      }
      continue
    }

    entries.push({
      path: rel,
      name: file.name,
      readText: () => file.text(),
      readDataUrl: () => fileToDataUrl(file),
      rawFile: file,
    })
  }

  if (!folderName && inputFiles.length === 1) {
    folderName = inputFiles[0]!.name.replace(/\.[^.]+$/, '')
  }
  return { folderName, entries }
}

/** Collects a brand folder / file list into a compact payload for the Branding Agent API. */
export async function collectBrandFolder(fileList: FileList | File[]): Promise<FolderExtractPayload> {
  const list = Array.from(fileList || [])
  const { folderName, entries } = await flattenEntries(list)

  const files: CollectedTextFile[] = []
  const assets: CollectedAssetFile[] = []
  let pptxSummary: FolderExtractPayload['pptxSummary'] = null

  // 1. Mine any .pptx file(s) using the existing client-side pptx miner
  const pptxFiles = entries.filter((e) => /\.pptx$/i.test(e.name) && e.rawFile).map((e) => e.rawFile!)
  if (pptxFiles.length > 0) {
    try {
      const mined = await extractFromFiles(pptxFiles)
      pptxSummary = {
        name: mined.name || undefined,
        primaryColor: mined.primaryColor || undefined,
        secondaryColor: mined.secondaryColor || undefined,
        accentColor: mined.accentColor || undefined,
        backgroundColor: mined.backgroundColor || undefined,
        headingFont: mined.headingFont || undefined,
        bodyFont: mined.bodyFont || undefined,
      }
      if (mined.logoLightDataUrl) {
        assets.push({ path: 'pptx/logo-light.png', name: 'PPTX Logo (light bg)', dataUrl: mined.logoLightDataUrl, hint: 'logo color light-bg' })
      }
      if (mined.logoDataUrl) {
        assets.push({ path: 'pptx/logo-dark.png', name: 'PPTX Logo (dark bg)', dataUrl: mined.logoDataUrl, hint: 'logo white dark-bg' })
      }
    } catch {
      // non-fatal if pptx fails to parse
    }
  }

  // 2. Collect highest-priority text files (tokens, CSS, JSON, README/guides)
  const textEntries = entries
    .filter((e) => TEXT_EXT_RE.test(e.name))
    .sort((a, b) => textPriority(b.path) - textPriority(a.path))
    .slice(0, MAX_TEXT_FILES)

  for (const e of textEntries) {
    try {
      const content = (await e.readText()).slice(0, MAX_TEXT_CHARS_PER_FILE)
      if (content.trim()) files.push({ path: e.path, content })
    } catch {}
  }

  // 3. Collect highest-priority visual assets (logos, icons, favicons, brand screenshots)
  const imageEntries = entries
    .filter((e) => IMAGE_EXT_RE.test(e.name))
    .sort((a, b) => assetPriority(b.path) - assetPriority(a.path))
    .slice(0, Math.max(0, MAX_ASSETS - assets.length))

  for (const e of imageEntries) {
    try {
      let dataUrl = await e.readDataUrl()
      dataUrl = await downscaleRasterIfNeeded(dataUrl)
      if (dataUrl && dataUrl.length <= MAX_ASSET_DATAURL_CHARS * 1.4) {
        assets.push({ path: e.path, name: e.name, dataUrl })
      }
    } catch {}
  }

  return {
    folderName,
    files,
    assets,
    pptxSummary,
    stats: {
      totalFilesScanned: entries.length,
      textFilesCollected: files.length,
      assetsCollected: assets.length,
      pptxMined: Boolean(pptxSummary),
    },
  }
}

/** Converts a single uploaded image file (logo / favicon) to a compact data: URL. */
export async function readLogoFileAsDataUrl(file: File): Promise<string> {
  const raw = await fileToDataUrl(file)
  return downscaleRasterIfNeeded(raw, 720)
}
