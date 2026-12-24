// fb-sidebar (feedback 7): what a sidebar_changed frame (a pin, chat or project changed in another tab or device) makes this tab reload. Pure.
import type { SidebarScope } from '../../../shared/contracts/userEvents.ts'

export type SidebarReload = 'sessions' | 'pins' | 'projects'

/** The lists to read again for one scope. A project change also moves chats (move, delete), so it reads the chats too; nothing here toasts. */
export function reloadsFor(scope: SidebarScope): SidebarReload[] {
  if (scope === 'pins') return ['pins']
  if (scope === 'projects') return ['projects', 'sessions']
  return ['sessions']
}

/** Runs the reloads of a scope once each, whatever the handlers do (a failing one never stops the others). */
export function applySidebarScope(scope: SidebarScope, run: Record<SidebarReload, () => unknown>): void {
  for (const r of reloadsFor(scope)) {
    try {
      void Promise.resolve(run[r]()).catch(() => {})
    } catch {
      // a reload that throws is its own failure
    }
  }
}
