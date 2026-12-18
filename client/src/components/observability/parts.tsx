// Small pieces the Observability tabs share: surface classes (the Costs page's, so the two admin pages read as one family), the state
// panel, the loading placeholder, and the JSON reader every tab's request goes through. Theme tokens only.
import type { ComponentType, ReactNode } from 'react'
import Skeleton from '../Skeleton.tsx'

export const control = 'min-h-11 rounded-control bg-raised border border-[var(--border)] px-2.5 text-body focus:border-[var(--accent)]'
export const card = 'rounded-panel border border-[var(--border)] bg-raised shadow-raised'
export const segWell = 'inline-flex max-w-full overflow-x-auto rounded-control bg-sunk p-0.5 gap-0.5'
export const segBtn = (on: boolean) =>
  `shrink-0 min-h-11 rounded-control px-3 text-label font-medium transition-colors duration-fast ${
    on ? 'bg-raised text-[var(--text)] shadow-raised' : 'text-[var(--muted)] hover:text-[var(--text)]'
  }`
export const primaryBtn = 'min-h-11 inline-flex items-center gap-1.5 rounded-control bg-action text-on-action px-3.5 text-body font-semibold hover:opacity-90 transition duration-fast'
export const secondaryBtn =
  'min-h-11 inline-flex items-center gap-1.5 rounded-control border border-[var(--border)] bg-raised px-3.5 text-body font-medium hover:bg-sunk disabled:opacity-50 disabled:cursor-not-allowed transition-colors duration-fast'

interface StatePanelProps {
  icon?: ComponentType<{ size?: number; className?: string }>
  title: string
  hint: string
  role?: string
  children?: ReactNode
}

export function StatePanel({ icon, title, hint, role, children }: StatePanelProps) {
  const IconCmp = icon
  return (
    <div role={role} className="mx-auto my-8 max-w-lg rounded-panel border border-dashed border-[var(--border)] px-6 py-8 text-center">
      {IconCmp && <IconCmp size={22} className="mx-auto mb-3 text-[var(--muted)]" />}
      <h2 className="text-title font-semibold text-[var(--text)]">{title}</h2>
      <p className="mt-2 text-body text-[var(--muted)]">{hint}</p>
      {children && <div className="mt-4">{children}</div>}
    </div>
  )
}

export function LoadingRows({ label }: { label: string }) {
  return (
    <div role="status" aria-live="polite" className="py-4 space-y-3">
      <p className="text-label text-[var(--muted)]">{label}</p>
      <Skeleton className="h-40 w-full" rounded="rounded-panel" />
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-8 w-full" />
      ))}
    </div>
  )
}

export interface JsonResult<T> {
  ok: boolean
  status: number
  body: (T & { code?: string; error?: string }) | null
}

/** GET a JSON route; a proxy's HTML error page keeps only the status. */
export async function getObsJson<T>(url: string, signal: AbortSignal): Promise<JsonResult<T>> {
  const r = await fetch(url, { signal, headers: { accept: 'application/json' } })
  let body: JsonResult<T>['body'] = null
  try {
    body = await r.json()
  } catch {
    // not JSON
  }
  return { ok: r.ok, status: r.status, body }
}
