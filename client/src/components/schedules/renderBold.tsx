import type { ReactNode } from 'react'

/** "**x**" in a catalog string is bold; nothing else is markup. */
export function renderBold(s: string): ReactNode {
  return s.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part))
}
