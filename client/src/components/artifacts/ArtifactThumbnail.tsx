import { useState } from 'react'
import type { ReactNode } from 'react'

// The artifact preview (v2-scope charts-c8, design-charts §5.6): a lazy `<img>` of the server thumbnail (an SVG, 640x360) in a fixed 16:9 frame, so a card is the same
// size loading, loaded and failed (no layout shift). It is decorative (alt=""): the card already names the artifact. The `fallback` tile (the kind icon, app tokens, so it
// follows light and dark) is drawn when there is no URL (ARTIFACT_THUMBNAILS=off), and stays underneath while the image loads and after an error or a 204 (the server
// answers 204 when nothing can be drawn; the browser fires onError for it).

interface ArtifactThumbnailProps {
  /** `thumbnailUrl` of the listing or the version meta; null/undefined/'' = nothing to fetch */
  src?: string | null
  /** the kind-icon tile */
  fallback: ReactNode
  className?: string
}

export default function ArtifactThumbnail({ src, fallback, className = '' }: ArtifactThumbnailProps) {
  // the state is keyed by the URL: a new revision (a new `src`) tries again, a failed one does not hide the next
  const [done, setDone] = useState<{ src: string; ok: boolean } | null>(null)
  const settled = done && done.src === src ? done : null
  const showImg = !!src && settled?.ok !== false
  const state = !showImg ? 'fallback' : settled?.ok ? 'loaded' : 'loading'
  return (
    <span data-artifact-thumb="" data-thumb-state={state} className={`relative block aspect-video w-full overflow-hidden bg-surface-2 ${className}`}>
      {state !== 'loaded' && (
        <span className="absolute inset-0 grid place-items-center text-muted" aria-hidden>
          {fallback}
        </span>
      )}
      {showImg && (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setDone({ src, ok: true })}
          onError={() => setDone({ src, ok: false })}
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-fast ${state === 'loaded' ? 'opacity-100' : 'opacity-0'}`}
        />
      )}
    </span>
  )
}
