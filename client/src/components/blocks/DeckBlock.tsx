import { useEffect, useState } from 'react'
import * as Icon from '../Icons.tsx'
import HtmlSlideFrame from '../deck/HtmlSlideFrame.tsx'
import type { FrameTemplate } from '../deck/HtmlSlideFrame.tsx'
import ArtifactCard from './ArtifactCard.tsx'
import VersionBadge from './VersionBadge.tsx'
import { ReviewBadge } from '../deck/DeckReviewParts.tsx'
import { deckReviewOf } from '../deck/deckReview.ts'
import type { ReviewSummaryLike } from '../deck/deckReview.ts'
import { getJSON } from '../../api.ts'
import { useT } from '../../lib/i18n.tsx'
import type { TFn } from '../../lib/tFn.ts'
import { useHeadState } from '../studio/useHeadState.ts'
import { deckDocVersion } from '../../../../shared/slideDocument.ts'

type SlideLike = string | { html?: string } | null

interface DeckBlockProps {
  block: { type?: string; review?: ReviewSummaryLike; deckId?: string | number | null; versionNo?: number; title?: string; slides?: SlideLike[] }
  onOpenDeck?: (id: string | number | null | undefined) => void
}

interface LiveDeck {
  title?: string
  slides?: SlideLike[]
  review?: ReviewSummaryLike
  meta?: { format?: string; review?: ReviewSummaryLike }
}

export default function DeckBlock({ block, onOpenDeck }: DeckBlockProps) {
  const t: TFn = useT()
  const [template, setTemplate] = useState<unknown>(null)
  // block.slides is a snapshot frozen when the deck was generated; the studio
  // edits the persisted deck (/api/decks/:id) without touching it. Fetch the
  // live deck by id so the card mirrors the current state, and re-fetch when the
  // studio broadcasts a save. Fall back to the snapshot while loading / on error.
  const [liveDeck, setLiveDeck] = useState<LiveDeck | null>(null)
  const head = useHeadState('deck', block.deckId)

  useEffect(() => {
    getJSON<{ template?: unknown }>('/api/deck-templates/selected')
      .then((r) => setTemplate(r.template || null))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!block.deckId) return
    let alive = true
    const load = () =>
      getJSON<{ deck?: LiveDeck }>(`/api/decks/${block.deckId}`)
        .then((d) => {
          if (alive) setLiveDeck(d?.deck || null)
        })
        .catch(() => {})
    load()
    const onSaved = (e: Event) => {
      if ((e as CustomEvent<{ deckId?: unknown }>).detail?.deckId === block.deckId) load()
    }
    window.addEventListener('prism:deck-saved', onSaved)
    return () => {
      alive = false
      window.removeEventListener('prism:deck-saved', onSaved)
    }
  }, [block.deckId])

  const slides: SlideLike[] = liveDeck?.slides || block.slides || []
  const title = liveDeck?.title || block.title
  const slideCount = slides.length
  // Legacy decks (old semantic-tree engine, removed) have slides that are objects
  // without an `html` field — the HTML preview would render blank. Detect and
  // show a notice instead so an old card doesn't look broken.
  const isHtml =
    block.type === 'deck-html' ||
    liveDeck?.meta?.format === 'html' ||
    slides.every((s) => typeof s === 'string' || (s && typeof s === 'object' && typeof s.html === 'string'))

  const meta = t('deckBlock.slideCount', {
    count: slideCount,
    slide: slideCount !== 1 ? t('deckBlock.slidePlural') : t('deckBlock.slideSingular'),
  })

  const cardIsOlder = Number.isInteger(block.versionNo) && head != null && head.versionNo > (block.versionNo as number)

  const first = slides[0]
  const thumb =
    isHtml && first ? (
      <HtmlSlideFrame html={typeof first === 'string' ? first : first?.html} template={template as FrameTemplate | null} docVersion={deckDocVersion({ meta: liveDeck?.meta ?? (block as { meta?: object }).meta })} title={`${title} — 1`} decorative />
    ) : undefined

  return (
    <ArtifactCard
      kind="deck"
      icon={<Icon.Presentation size={20} />}
      thumb={thumb}
      title={title}
      meta={meta}
      primary={
        isHtml
          ? {
              icon: <Icon.Presentation size={15} />,
              label: t('deckBlock.openStudio'),
              onClick: () => onOpenDeck?.(block.deckId),
              disabled: !block.deckId,
            }
          : null
      }
    >
      {!isHtml && <p className="text-label text-muted">{t('deckBlock.legacy')}</p>}
      {/* only a compact status: the full summary lives in the studio. The review belongs to the version the card shows: the live deck's own (the head) while the card is
          the head, else the one stamped on the block when that version was written */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
        <ReviewBadge review={liveDeck && !cardIsOlder ? deckReviewOf(liveDeck) : block.review} />
        <VersionBadge kind="deck" id={block.deckId} versionNo={block.versionNo} onOpen={onOpenDeck} />
      </div>
    </ArtifactCard>
  )
}
