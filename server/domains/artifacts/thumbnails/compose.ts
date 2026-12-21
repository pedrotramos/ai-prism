// One entry point to compose a thumbnail for any kind (design-charts §5.6). The input is the slice the routes read from the database (never the whole artifact).
import type { FrameTemplate } from '../../../../shared/deckTokenStyle.ts'
import type { ThumbKind } from '../../../../shared/thumbnails.ts'
import { composeDeckThumbnail, MAX_THUMB_BYTES } from './deck.ts'
import { composeDocumentThumbnail } from './document.ts'
import { composeSheetThumbnail } from './sheet.ts'

export { MAX_THUMB_BYTES }

/** What a thumbnail is drawn from: the first slide of a deck, the spec of a sheet, the top of a document. */
export type ThumbSource =
  | { kind: 'deck'; title: string; slide: string | null }
  | { kind: 'spreadsheet'; title: string; spec: unknown }
  | { kind: 'document'; title: string; markdown: string }

export type ThumbSourceKind = ThumbSource['kind'] & ThumbKind

/** The SVG, or null when there is nothing to draw (empty artifact, over the cap): the route then answers 204 and the client keeps its icon tile. */
export function composeThumbnail(source: ThumbSource, template: FrameTemplate | null): string | null {
  switch (source.kind) {
    case 'deck': return composeDeckThumbnail(source.slide, template)
    case 'spreadsheet': return composeSheetThumbnail(source.spec, template as never, source.title)
    case 'document': return composeDocumentThumbnail(source.title, source.markdown, template as never)
    default: return null
  }
}
