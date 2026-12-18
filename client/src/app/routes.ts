// Hash routes of the app shell. Hash-based so a route change never reaches the
// server (no server route table to keep in sync) and a deep link survives the
// Databricks Apps proxy. Pure parsing/building only; the shell applies the
// result (App.tsx via useSessions) and lib/hashRouter.js pushes it.
//
//   #/chat              new conversation
//   #/chat/:id          one conversation
//   #/history           all conversations
//   #/costs             admin Costs page (billed cost from the system tables)
//   #/observability[/:tab]  admin Observability page (activity, audit, ...); the tab is kept as typed
//   #/artifacts         every deck, spreadsheet, document and image of the caller (Artifacts tab)
//   #/s/:token          a share the caller received (a snapshot, read only)
//   #/agents            the Agents tab: every agent the caller can run (Studio, A2A, Unity Gateway)
//   #/agents/new        the Agent Studio entry ("Create agent": names the agent, then opens its Studio)
//   #/agents/studio/:id the Agent Studio of one agent (canvas, inspector, run, versions)
//   #/schedules         "Meus agendamentos": the user's own scheduled tasks (sched-t5); the page says by itself when the feature is off
//   #/agents/schedules  the scheduled agents page (W4-4; only while the server says agents are on)
//   #/projects[/:id]    reserved: projects (parsed, not routed yet)
//
// Anything else falls back to a new chat, never to a blank page.

// every route the shell understands; `projectId` only exists on the projects view
export type Route =
  | { view: 'chat'; sessionId: string | number | null }
  | { view: 'history' }
  | { view: 'costs' }
  | { view: 'observability'; tab: string | null }
  | { view: 'agents' }
  | { view: 'agentNew' }
  | { view: 'agentStudio'; id: string }
  | { view: 'schedules' }
  | { view: 'agentSchedules' }
  | { view: 'artifacts' }
  | { view: 'share'; token: string }
  | { view: 'projects'; projectId: string | null }

const NEW_CHAT: Readonly<Route> = Object.freeze({ view: 'chat', sessionId: null })

function decode(seg: string): string {
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

/** @param hash e.g. location.hash */
export function parseRoute(hash: string = ''): Route {
  const path = String(hash).replace(/^#/, '').split('?')[0] ?? ''
  const parts = path.split('/').filter(Boolean)
  const [head, id, ...rest] = parts
  if (head === 'agents' && id === 'studio' && rest.length === 1 && /^[0-9]{1,15}$/.test(rest[0]!)) return { view: 'agentStudio', id: rest[0]! }
  if (rest.length) return { ...NEW_CHAT }
  if (head === 'observability') return { view: 'observability', tab: id ? decode(id) : null }
  if (!head) return { ...NEW_CHAT }
  if (head === 'chat') return { view: 'chat', sessionId: id ? decode(id) : null }
  if (id) {
    if (head === 'agents' && id === 'new') return { view: 'agentNew' }
    if (head === 'agents' && id === 'schedules') return { view: 'agentSchedules' }
    if (head === 'projects') return { view: 'projects', projectId: decode(id) }
    if (head === 's') return { view: 'share', token: decode(id) }
    return { ...NEW_CHAT }
  }
  if (head === 'history') return { view: 'history' }
  if (head === 'costs') return { view: 'costs' }
  if (head === 'agents') return { view: 'agents' }
  if (head === 'schedules') return { view: 'schedules' }
  if (head === 'artifacts') return { view: 'artifacts' }
  if (head === 'projects') return { view: 'projects', projectId: null }
  return { ...NEW_CHAT }
}

/** The hash for a route object (the inverse of parseRoute). */
export function routeHash(route: Readonly<Route> = NEW_CHAT): string {
  switch (route.view) {
    case 'history':
      return '#/history'
    case 'costs':
      return '#/costs'
    case 'observability':
      return route.tab ? `#/observability/${encodeURIComponent(route.tab)}` : '#/observability'
    case 'agents':
      return '#/agents'
    case 'agentNew':
      return '#/agents/new'
    case 'agentStudio':
      return `#/agents/studio/${encodeURIComponent(route.id)}`
    case 'schedules':
      return '#/schedules'
    case 'agentSchedules':
      return '#/agents/schedules'
    case 'artifacts':
      return '#/artifacts'
    case 'share':
      return `#/s/${encodeURIComponent(route.token)}`
    case 'projects':
      return route.projectId ? `#/projects/${encodeURIComponent(route.projectId)}` : '#/projects'
    default:
      return route.sessionId ? `#/chat/${encodeURIComponent(route.sessionId)}` : '#/chat'
  }
}
