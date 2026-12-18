// Unity Catalog skills, the pure half of the admin release flow (SK1).
//
// UC keeps no readable versions of a skill ("finalizing again replaces the bundle"), so the APPROVED text is ours: a release
// copies SKILL.md into Lakebase together with its sha256, and the model is steered by that copy, never by the live source. A
// background or admin-triggered re-sync compares OUR sha256 with the source's; a difference flips the release to `changed`
// (the pin stays) until the admin has seen the diff and released again. An etag is advisory: it never decides a change.
import { parseSkillMd, sha256Hex } from './source.ts'
import type { BundleFile, SkillRef, UcSkillsSource } from './source.ts'

/** The namespaced name: UC skills never collide with an authored global skill (idx_skills_global_name). */
export const releaseName = (label: string, skill: string): string => `uc:${label}/${skill}`

export interface ReleaseCandidate {
  skillName: string
  name: string
  title: string
  description: string
  body: string
  skillMd: string
  sha256: string
  etag: string | null
  sizeChars: number
  disableModelInvocation: boolean
  ignoredFiles: BundleFile[]
}

/** Reads the skill (caller token) and prepares what a release pins. Throws SourceError (bad_frontmatter, too_large, not_found…). */
export async function buildRelease(source: UcSkillsSource, token: string, ref: SkillRef): Promise<ReleaseCandidate> {
  const bundle = await source.readBundle(token, ref)
  const parsed = parseSkillMd(bundle.skillMd)
  const meta = await source.get(token, ref)
  return {
    skillName: ref.name,
    name: releaseName(source.label, ref.name),
    title: parsed.name,
    description: meta?.description || parsed.description,
    body: parsed.body,
    skillMd: bundle.skillMd,
    sha256: sha256Hex(bundle.skillMd),
    etag: meta?.etag ?? null,
    sizeChars: parsed.body.length,
    disableModelInvocation: parsed.disableModelInvocation,
    ignoredFiles: bundle.files.filter((f) => f.kind === 'ignored'),
  }
}

/** Compares the source's current SKILL.md with the pin by sha256. */
export async function detectChange(
  source: UcSkillsSource,
  token: string,
  row: { sha256: string; skill_name: string }
): Promise<{ changed: boolean; sha256: string; etag: string | null }> {
  const ref = { name: row.skill_name }
  const bundle = await source.readBundle(token, ref)
  const sha = sha256Hex(bundle.skillMd)
  const meta = await source.get(token, ref)
  return { changed: sha !== row.sha256, sha256: sha, etag: meta?.etag ?? null }
}

export interface DiffLine {
  t: 'same' | 'add' | 'del'
  text: string
}

const lines = (s: string): string[] => String(s).replace(/\n$/, '').split('\n')

/** A line diff (longest common subsequence): deletions before additions inside a changed run. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = lines(before)
  const b = lines(after)
  const n = a.length
  const m = b.length
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? (lcs[i + 1]![j + 1] as number) + 1 : Math.max(lcs[i + 1]![j] as number, lcs[i]![j + 1] as number)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ t: 'same', text: a[i] as string })
      i++
      j++
    } else if ((lcs[i + 1]![j] as number) >= (lcs[i]![j + 1] as number)) out.push({ t: 'del', text: a[i++] as string })
    else out.push({ t: 'add', text: b[j++] as string })
  }
  while (i < n) out.push({ t: 'del', text: a[i++] as string })
  while (j < m) out.push({ t: 'add', text: b[j++] as string })
  return out
}
