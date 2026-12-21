// Public surface of the agents domain (design-2-1.md §2.1): what other domains import. A domain reaches another one only
// through its index.ts; the route registrars stay imported by server/index.ts (route order is a contract, and a registrar
// that pulled the schedules barrel from here would close an import cycle).
export type { AgentDefinition, AgentToolRef, AgentSchedule } from './agents/definition.ts'
export { approvalHash } from './agents/definition.ts'
export { isAgentKey, defaultAgentRegistry } from './agents/sources.ts'
export { onAgentsChanged } from './agents/events.ts'
export { nextOccurrence, describeSchedule } from './agents/schedule.ts'
export { newPkce, stateLedgerId, defaultRedirectBase } from './a2aOauth.ts'
// Exception, on purpose: schedules/{scheduleTool,scheduleService,offlineGrant}.ts sit in the import closure that
// schedule.lint.test.ts proves never reaches the agent runner, and this barrel pulls sources.ts (the runner's side). They
// import the leaf modules (agents/schedule.ts, agents/definition.ts, a2aOauth.ts) directly; RS-15 lists them in its allowlist.
