// What a studio save says about itself (versioning-v2, design-versioning.md §4.1 / §4.7): `commit: true` makes the save a version (Save, Accept), its
// absence is an autosave (the head changes, no version); `source` is studio_save or studio_ai and nothing else: a client never names another source.
import type { StudioWriteOpts } from '../db/_internal.ts'

export function readStudioWrite(body: { commit?: unknown; source?: unknown } | null | undefined): StudioWriteOpts {
  const commit = body?.commit === true
  return { commit, source: commit && body?.source === 'studio_ai' ? 'studio_ai' : 'studio_save' }
}
