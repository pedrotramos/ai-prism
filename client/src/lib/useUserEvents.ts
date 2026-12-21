// F5: the React side of lib/userEvents.ts. useUserEvents() is called ONCE, by the Shell; consumers subscribe with onUserEvent / onCatchUp.
import { useEffect } from 'react'
import { startUserEvents } from './userEvents.ts'

/** Owns the tab's single EventSource for as long as the Shell is mounted. */
export function useUserEvents(): void {
  useEffect(() => startUserEvents(), [])
}
