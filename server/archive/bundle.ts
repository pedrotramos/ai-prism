// Archive members -> the text the model sees, plus the manifest persisted in
// chat_messages.attachments (object form, design B.4 "Chat flow"). Pure.
import { UNSAFE_NAME_CHARS } from './memberPolicy.ts'
import type { ExtractResult, ExtractedImage, SkipReason, SkippedMember } from './zipGuard.ts'

export interface BundleManifest {
  name: string
  kind: 'zip' | 'folder'
  read: number
  skipped: number
  members: Array<{ path: string; chars: number; truncated?: boolean }>
  /** Images sent to the model as vision input (chat), by their path inside the archive. */
  images?: Array<{ path: string; bytes: number }>
  skippedList?: SkippedMember[]
}

const LIST_CAP = 50

export type BundleLang = 'pt' | 'en' | 'es'

// What the MODEL (and the persisted user row) reads: headings and a human reason per skip, in the turn's language.
// The reason texts are the ones the UI shows (client/src/lib/locales/*/composer.ts `attach.skip.*`); keep them in step.
const COPY: Record<BundleLang, { images: (name: string) => string; notRead: (n: number) => string; more: (n: number) => string; reasons: Record<SkipReason, string> }> = {
  pt: {
    images: (n) => `### Imagens de ${n} (enviadas ao modelo como imagens, nesta ordem; os caminhos são os do ZIP, os mesmos que o HTML/CSS referencia)`,
    notRead: (n) => `### Não lidos (${n})`,
    more: (n) => `… e mais ${n}`,
    reasons: {
      hidden: 'Arquivo ou pasta oculta', ignored_dir: 'Pasta ignorada (node_modules, .git, build…)', symlink: 'Atalho (link simbólico)', not_regular: 'Não é um arquivo comum',
      nested_archive: 'Arquivo compactado dentro do ZIP, não aberto', unsupported_type: 'Tipo de arquivo sem suporte', type_mismatch: 'O conteúdo não confere com a extensão', binary: 'Arquivo binário',
      too_large: 'Grande demais', bad_path: 'Caminho longo ou profundo demais', duplicate: 'Nome duplicado', over_count: 'Acima do limite de arquivos',
      over_text_budget: 'Acima do limite de texto desta mensagem', secret_like: 'Parece um segredo (chaves, .env): nunca é lido',
      image_over_count: 'Imagens demais neste ZIP: só as primeiras vão ao modelo', image_too_large: 'Imagem grande demais', image_over_budget: 'Acima do limite de bytes de imagens deste ZIP',
      model_no_vision: 'O modelo escolhido não aceita imagens',
    },
  },
  en: {
    images: (n) => `### Images from ${n} (sent to the model as images, in this order; the paths are the ZIP's own, the ones the HTML/CSS references)`,
    notRead: (n) => `### Not read (${n})`,
    more: (n) => `… and ${n} more`,
    reasons: {
      hidden: 'Hidden file or folder', ignored_dir: 'Ignored folder (node_modules, .git, build…)', symlink: 'Shortcut (symbolic link)', not_regular: 'Not a regular file',
      nested_archive: 'Archive inside the ZIP, not opened', unsupported_type: 'File type not supported', type_mismatch: 'Content does not match the extension', binary: 'Binary file',
      too_large: 'Too large', bad_path: 'Path too long or too deep', duplicate: 'Duplicate name', over_count: 'Over the file limit',
      over_text_budget: 'Over the text limit for this message', secret_like: 'Looks like a secret (keys, .env): never read',
      image_over_count: 'Too many images in this ZIP: only the first ones go to the model', image_too_large: 'Image too large', image_over_budget: 'Over the image size budget of this ZIP',
      model_no_vision: 'The selected model does not accept images',
    },
  },
  es: {
    images: (n) => `### Imágenes de ${n} (enviadas al modelo como imágenes, en este orden; las rutas son las del ZIP, las mismas que referencia el HTML/CSS)`,
    notRead: (n) => `### No leídos (${n})`,
    more: (n) => `… y ${n} más`,
    reasons: {
      hidden: 'Archivo o carpeta oculta', ignored_dir: 'Carpeta ignorada (node_modules, .git, build…)', symlink: 'Acceso directo (enlace simbólico)', not_regular: 'No es un archivo normal',
      nested_archive: 'Archivo comprimido dentro del ZIP, no se abre', unsupported_type: 'Tipo de archivo no admitido', type_mismatch: 'El contenido no coincide con la extensión', binary: 'Archivo binario',
      too_large: 'Demasiado grande', bad_path: 'Ruta demasiado larga o profunda', duplicate: 'Nombre duplicado', over_count: 'Por encima del límite de archivos',
      over_text_budget: 'Por encima del límite de texto de este mensaje', secret_like: 'Parece un secreto (claves, .env): nunca se lee',
      image_over_count: 'Demasiadas imágenes en este ZIP: solo las primeras llegan al modelo', image_too_large: 'Imagen demasiado grande', image_over_budget: 'Por encima del límite de bytes de imágenes de este ZIP',
      model_no_vision: 'El modelo elegido no acepta imágenes',
    },
  },
}

const UNSAFE_RUNS = new RegExp(`(?:${UNSAFE_NAME_CHARS.source})+`, 'g')

/** A name is data: none of the characters the guard refuses in a name (controls, bidi, zero-width, BOM), so it cannot open a heading or a new line in the prompt or the UI, nor reorder it. */
export function sanitizeName(s: string): string {
  return s.replace(UNSAFE_RUNS, ' ').trim()
}

export function buildBundle(
  archiveName: string,
  result: ExtractResult,
  opts: { origin: 'zip' | 'folder'; textChars: number; lang?: BundleLang; /** false: the selected model takes no images; they are listed as not read */ acceptImages?: boolean },
): { text: string; manifest: BundleManifest; images: Array<ExtractedImage & { label: string }> } {
  const name = sanitizeName(archiveName)
  const read: ExtractResult['members'] = []
  const skipped: SkippedMember[] = result.skipped.map((s) => ({ path: sanitizeName(s.path), reason: s.reason }))
  let chars = 0
  const copy = COPY[opts.lang ?? 'pt'] ?? COPY.pt
  const acceptImages = opts.acceptImages !== false
  if (!acceptImages) for (const im of result.images ?? []) skipped.push({ path: sanitizeName(im.path), reason: 'model_no_vision' })
  for (const m of result.members) {
    if (chars + m.text.length > opts.textChars) {
      skipped.push({ path: sanitizeName(m.path), reason: 'over_text_budget' as SkipReason })
      continue
    }
    chars += m.text.length
    read.push(m)
  }
  // images sorted by path, so the order the model receives them is the order listed (and stable)
  const images = [...(acceptImages ? result.images ?? [] : [])]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((im) => ({ ...im, path: sanitizeName(im.path), label: `${name}/${sanitizeName(im.path)}` }))
  const imageBlock = images.length ? `${copy.images(name)}\n${images.map((im, i) => `${i + 1}. ${im.label}`).join('\n')}` : ''
  const blocks = read.map((m) => `### Arquivo: ${name}/${sanitizeName(m.path)}\n${m.text}`)
  const shown = skipped.slice(0, LIST_CAP)
  const notRead = skipped.length
    ? `${copy.notRead(skipped.length)}\n${shown.map((s) => `- ${s.path} (${copy.reasons[s.reason] ?? s.reason})`).join('\n')}${skipped.length > shown.length ? `\n- ${copy.more(skipped.length - shown.length)}` : ''}`
    : ''
  const manifest: BundleManifest = {
    name,
    kind: opts.origin,
    read: read.length + images.length,
    skipped: skipped.length,
    members: read.slice(0, LIST_CAP).map((m) => ({ path: sanitizeName(m.path), chars: m.text.length, ...(m.truncated ? { truncated: true } : {}) })),
    ...(images.length ? { images: images.slice(0, LIST_CAP).map((im) => ({ path: im.path, bytes: im.bytes })) } : {}),
    ...(shown.length ? { skippedList: shown } : {}),
  }
  return { text: [...blocks, imageBlock, notRead].filter(Boolean).join('\n\n'), manifest, images }
}
