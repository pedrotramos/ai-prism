// The tool-class registry (v2-scope runner-t4, design D.2): every tool has ONE data class, and an unknown one is company_data (fail closed).
//
//   AC1  every resolver kind registered in server/tools.ts, and every AgentToolRef, has a class (a source scan, like T0's lock-key scan)
//   AC2  a schedule needs the user's identity when its tool set holds a company_data or personal_credential tool
//   and no tool is offline-capable until T9
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { classOfResolverKind, classOfToolRef, needsUserIdentity, offlineCapable, RESOLVER_KIND_CLASS } from './toolClass.ts'

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

test('AC1 every resolver kind that server/tools.ts (and the artifact tools) registers has a class', () => {
  const src = fs.readFileSync(path.join(SERVER, 'tools.ts'), 'utf8') + fs.readFileSync(path.join(SERVER, 'artifactTools.ts'), 'utf8')
  const kinds = new Set<string>()
  for (const m of src.matchAll(/resolvers\.set\([^,]+,\s*\{\s*kind:\s*'([a-z-]+)'/g)) kinds.add(m[1]!)
  for (const m of src.matchAll(/invokeToolRaw[\s\S]{0,4000}/g)) for (const k of m[0].matchAll(/resolver\.kind === '([a-z-]+)'/g)) kinds.add(k[1]!)
  assert.ok(kinds.size >= 8, `the scan found the kinds (${[...kinds].join(', ')})`)
  for (const k of kinds) assert.ok(Object.hasOwn(RESOLVER_KIND_CLASS, k), `resolver kind '${k}' has a class`)
  assert.ok(Object.hasOwn(RESOLVER_KIND_CLASS, 'artifact'), 'the artifact kind is classed')
})

test('the classes of D.2', () => {
  for (const k of ['image-gen', 'artifact']) assert.equal(classOfResolverKind(k), 'none', k)
  for (const k of ['web-search', 'web-fetch']) assert.equal(classOfResolverKind(k), 'public_web', k)
  for (const k of ['genie', 'genie-one', 'vector-search', 'uc', 'python', 'mcp-external', 'mcp-external-error']) assert.equal(classOfResolverKind(k), 'company_data', k)
  assert.equal(classOfResolverKind('something-new'), 'company_data', 'an unregistered kind fails closed')
  assert.equal(classOfResolverKind(undefined), 'company_data')
})

test('AC1 every AgentToolRef is classed; an MCP service is company_data when it is the managed Databricks class, personal_credential otherwise', () => {
  assert.equal(classOfToolRef('web_search'), 'public_web')
  assert.equal(classOfToolRef('generate_image'), 'none')
  for (const t of ['artifact:deck', 'artifact:spreadsheet', 'artifact:document']) assert.equal(classOfToolRef(t), 'none')
  assert.equal(classOfToolRef('genie_one'), 'company_data')
  assert.equal(classOfToolRef('mcp:main.default.svc'), 'company_data', 'no catalog: fail closed')
  const cat = new Map([['main.default.db', { credentialClass: 'databricks' }], ['main.default.user', { credentialClass: 'per_user' }]])
  assert.equal(classOfToolRef('mcp:main.default.db', cat), 'company_data')
  assert.equal(classOfToolRef('mcp:main.default.user', cat), 'personal_credential')
  assert.equal(classOfToolRef('mcp:main.default.unknown', cat), 'company_data')
  assert.equal(classOfToolRef('not_a_tool'), 'company_data')
})

test('AC2 needsUserIdentity: only none and public_web tools can run as the app', () => {
  assert.equal(needsUserIdentity([]), false)
  assert.equal(needsUserIdentity(['web_search', 'artifact:deck', 'generate_image']), false)
  assert.equal(needsUserIdentity(['web_search', 'genie_one']), true)
  assert.equal(needsUserIdentity(['mcp:a.b.c']), true)
  assert.equal(needsUserIdentity(['web_search', 'who_knows']), true)
})

test('no tool is offline-capable until T9', () => {
  for (const t of ['web_search', 'generate_image', 'artifact:deck', 'genie_one', 'mcp:a.b.c', 'unknown']) assert.equal(offlineCapable(t), false, t)
})
