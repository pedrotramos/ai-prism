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

const UNSAFE_RUNS = new RegExp(`(?:${UNSAFE_NAME_CHARS.source})+`, 'g')

/** A name is data: none of the characters the guard refuses in a name (controls, bidi, zero-width, BOM), so it cannot open a heading or a new line in the prompt or the UI, nor reorder it. */
export function sanitizeName(s: string): string {
  return s.replace(UNSAFE_RUNS, ' ').trim()
}

export function buildBundle(
  archiveName: string,
  result: ExtractResult,
  opts: { origin: 'zip' | 'folder'; textChars: number },
): { text: string; manifest: BundleManifest; images: Array<ExtractedImage & { label: string }> } {
  const name = sanitizeName(archiveName)
  const read: ExtractResult['members'] = []
  const skipped: SkippedMember[] = result.skipped.map((s) => ({ path: sanitizeName(s.path), reason: s.reason }))
  let chars = 0
  for (const m of result.members) {
    if (chars + m.text.length > opts.textChars) {
      skipped.push({ path: sanitizeName(m.path), reason: 'over_text_budget' as SkipReason })
      continue
    }
    chars += m.text.length
    read.push(m)
  }
  // images sorted by path, so the order the model receives them is the order listed (and stable)
  const images = [...(result.images ?? [])]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((im) => ({ ...im, path: sanitizeName(im.path), label: `${name}/${sanitizeName(im.path)}` }))
  const imageBlock = images.length
    ? `### Imagens de ${name} (enviadas ao modelo como imagens, nesta ordem; os caminhos são os do ZIP, os mesmos que o HTML/CSS referencia)\n${images.map((im, i) => `${i + 1}. ${im.label}`).join('\n')}`
    : ''
  const blocks = read.map((m) => `### Arquivo: ${name}/${sanitizeName(m.path)}\n${m.text}`)
  const shown = skipped.slice(0, LIST_CAP)
  const notRead = skipped.length
    ? `### Não lidos (${skipped.length})\n${shown.map((s) => `- ${s.path} (${s.reason})`).join('\n')}${skipped.length > shown.length ? `\n- … e mais ${skipped.length - shown.length}` : ''}`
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
