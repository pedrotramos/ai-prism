// Expectations that follow the migration FILES, so a PR that adds a migration or a policy does not collide with every other one at integration.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'migrations')
const upFiles = () => fs.readdirSync(DIR).filter((f) => /^\d{4}_.*\.up\.sql$/.test(f)).sort()

/** the versions above `n`, highest first: what `migrateDown(..., { to: n })` reverts */
export const revertedAbove = (n) => upFiles().map((f) => Number(f.slice(0, 4))).filter((v) => v > n).sort((a, b) => b - a)

/** distinct policies CREATEd by migrations numbered above `n` (a policy dropped and recreated under the same name counts once) */
export function policiesCreatedAbove(n) {
  const names = new Set()
  for (const f of upFiles()) {
    if (Number(f.slice(0, 4)) <= n) continue
    const sql = fs.readFileSync(path.join(DIR, f), 'utf8')
    for (const m of sql.matchAll(/CREATE POLICY\s+(\w+)\s+ON\s+(\S+)/gi)) names.add(`${m[2]}.${m[1]}`)
  }
  return names.size
}
