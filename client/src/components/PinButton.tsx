import * as Icon from './Icons.tsx'
import { useT } from '../lib/i18n.tsx'
import { iconBtn } from './projects/ui.tsx'
import { usePins } from '../hooks/usePins.ts'
import type { PinKind } from '../lib/pins.ts'

// One pin toggle (F1): the same control on a chat row, a project card, an agent card and an artifact card. aria-pressed carries the state; the
// name says what it pins ("Pin <title>"). The target is at least 24 px (the base iconBtn is 36 px, 44 px on touch screens).
export default function PinButton({ kind, id, title, className = '', stopPropagation = false }: { kind: PinKind; id: string | number; title: string; className?: string; stopPropagation?: boolean }) {
  const t = useT()
  const { isPinned, toggle } = usePins()
  const on = isPinned(kind, id)
  return (
    <button
      type="button"
      data-testid="pin-toggle"
      data-pinned={on ? 'true' : 'false'}
      aria-pressed={on}
      aria-label={t(on ? 'pins.unpinAria' : 'pins.pinAria', { title })}
      title={t(on ? 'pins.unpin' : 'pins.pin')}
      onClick={(e) => {
        if (stopPropagation) e.stopPropagation()
        void toggle(kind, id, !on)
      }}
      className={`${iconBtn} ${on ? 'text-[var(--accent-text)]' : ''} ${className}`}
    >
      <Icon.Pin size={14} filled={on} />
    </button>
  )
}
