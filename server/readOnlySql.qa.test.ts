// QA r3 B1 (PR #242): `SELECT create_file(...)`, `copy_file(...)` and `try_copy_file(...)` write files with the caller's permissions.
//
// The first version of this file (QA's RED patch) asserted that our text gate REFUSES them. D30 changes where that is decided: a text scanner cannot
// prove a SELECT has no side effects (it cannot see inside UDFs, views, masks, or functions Databricks adds later), so read-only is enforced by
// Databricks. The export statement runs with a token limited to `sql:restricted-query` (server/domains/genie/genieReadOnlyToken.ts).
//
// So the contract now has two halves, and this file pins the first:
//   1. these statements ARE one SELECT, and the shape check says so on purpose (below). If it refused them again it would be back to guessing.
//   2. Databricks refuses them: server/domains/genie/genieExport.test.ts, "QA r3: create_file, copy_file and try_copy_file ...", runs them against a mock workspace that
//      refuses them in the restricted session, and proves every statement of the export is sent with the restricted token and nothing is written. The live
//      evidence is probe P1 (scripts/probe/genie-export-readonly.mjs): DML, DDL and volume access are refused in the restricted session. The file functions
//      themselves are a Beta that was not enabled on the probe workspace, so they could not be run there, even with the full token.
//
//   node --test server/readOnlySql.qa.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { isSingleSelectStatement } from './readOnlySql.ts'

for (const [name, sql] of [
  ['create_file writes caller-selected content to a volume', "SELECT create_file(content => 'data', destination_path => '/Volumes/c/s/v/x.txt', if_file_exists => 'overwrite')"],
  ['copy_file writes a source file to a caller-selected destination', "SELECT copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')"],
  ['try_copy_file writes a source file to a caller-selected destination', "SELECT try_copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')"],
] as const) {
  test(`shape check: ${name} is ONE select, so it passes by design; Databricks' restricted session is what refuses it`, () => {
    assert.equal(isSingleSelectStatement(sql), true)
  })
}
