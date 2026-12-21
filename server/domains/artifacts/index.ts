// Public surface of the artifacts domain (design-2-1.md §2.1): what other domains import. A domain reaches another one only
// through its index.ts; the route registrars stay imported by server/index.ts (route order is a contract).
export { createArtifactStage, applyStagedArtifacts } from './artifactPersist.ts'
export { artifactReadSql, artifactWriteSql, liveSharedArtifactSql, ARTIFACT_TABLE } from './artifactAccess.ts'
export type { ArtifactKind } from './artifactAccess.ts'
export { withLeaseWrite } from './artifactLease.ts'
export { shareRank } from './shareAccess.ts'
export { normalizeSharing } from './sharingPolicy.ts'
