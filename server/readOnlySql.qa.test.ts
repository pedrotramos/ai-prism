import test from 'node:test'
import assert from 'node:assert/strict'
import { isReadOnlySql } from './readOnlySql.ts'

for (const [name, sql] of [
  ['create_file writes caller-selected content to a volume', "SELECT create_file(content => 'data', destination_path => '/Volumes/c/s/v/x.txt', if_file_exists => 'overwrite')"],
  ['copy_file writes a source file to a caller-selected destination', "SELECT copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')"],
  ['try_copy_file writes a source file to a caller-selected destination', "SELECT try_copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')"],
] as const) {
  test(`read-only gate rejects ${name}`, () => {
    assert.equal(isReadOnlySql(sql), false)
  })
}
