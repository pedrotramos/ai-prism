// versioning-v4 (QA round 1, B3): the order of a /state read against the news that arrives while it is in flight.
//
// A /state read can resolve after the artifact_version / artifact_phase event it raced, with the answer from before it. Applying it would put the badge, the draft flag
// or the lock back in the past. The gate orders them:
//  - requests are numbered; a response from an OLDER request than one already applied is dropped;
//  - an artifact_version floors the version and the revision only moves forward, so even the newest request is dropped if it answers below what is known;
//  - a read issued before a lock event (a phase, a busy answer, a sealed version) may refresh the numbers but never drives the lock.
export interface GateTicket {
  n: number
  events: number
}
export interface GateState {
  versionNo: number
  revision: number
}

export function createStateGate() {
  let issued = 0
  let applied = 0
  let events = 0
  let floorVersion = 0
  let floorRevision = 0
  return {
    begin(): GateTicket {
      return { n: ++issued, events }
    },
    /** An artifact_version event: true when it was news (it raises the floor and outranks every read issued before it). */
    noteVersion(versionNo: number): boolean {
      if (!(versionNo > floorVersion)) return false
      floorVersion = versionNo
      events++
      return true
    },
    /** A lock event that carries no number (artifact_phase, a 409 busy). */
    noteEvent(): void {
      events++
    },
    /** May the response of `t` be applied to the numbers? */
    accept(t: GateTicket, s: GateState): boolean {
      if (t.n < applied) return false
      if (s.versionNo < floorVersion || s.revision < floorRevision) return false
      applied = t.n
      floorVersion = Math.max(floorVersion, s.versionNo)
      floorRevision = Math.max(floorRevision, s.revision)
      return true
    },
    /** May the response of `t` change the lock? Only if no lock event happened since it was issued. */
    drivesLock(t: GateTicket): boolean {
      return t.events === events
    },
  }
}
export type StateGate = ReturnType<typeof createStateGate>
