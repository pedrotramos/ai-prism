// A30-2 r6: FROM / JOIN are keywords only outside backtick identifiers, string literals and comments.
//   node --test server/domains/genie/genieSqlKeyword.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseGenieAssets } from './genieProvenance.ts'

const tables = (sql: string) => parseGenieAssets({ text: '', queryItems: [{ sql }], conversationId: 'c'.repeat(32), workspaceHost: 'example.databricks.com' }).tables

test('keywords inside quoted identifiers are not sources (QA r5)', () => {
  assert.deepEqual(tables('SELECT `alias FROM fake.cat.table` AS x FROM real.cat.table'), ['real.cat.table'])
  assert.deepEqual(tables('SELECT * FROM real.cat.table WHERE `alias JOIN fake.cat.table` = 1'), ['real.cat.table'])
  assert.deepEqual(tables('SELECT * FROM real.cat.table WHERE `broken FROM fake.cat.table'), ['real.cat.table'])
})

test('a keyword is only a keyword outside quotes, strings and comments', () => {
  const cases: Array<[string, string[]]> = [
    ['SELECT "alias FROM fake.cat.table" AS x FROM real.cat.table', ['real.cat.table']], // double-quoted string
    ["SELECT 'x JOIN fake.cat.table' AS x FROM real.cat.table", ['real.cat.table']],
    ['SELECT 1 /* a\nFROM fake.cat.table\nJOIN fake.cat.t2 */ FROM real.cat.table', ['real.cat.table']], // a comment spanning lines
    ['SELECT 1 -- FROM fake.cat.table\nFROM real.cat.table', ['real.cat.table']],
    ['SELECT `a``b FROM fake.cat.table` AS x FROM real.cat.table', ['real.cat.table']], // escaped backtick inside the identifier
    ['SELECT `a FROM fake.cat.table', []], // an unterminated backtick blanks to the end of input
    ['SELECT * FROM real.cat.table WHERE `broken FROM fake.cat.table JOIN fake.cat.t2', ['real.cat.table']],
    ["SELECT 'broken FROM fake.cat.table", []], // an unterminated string blanks to the end too
    ['SELECT /* broken FROM fake.cat.table', []],
    ['SELECT `x` FROM `real`.`cat`.`table` JOIN `j`.`k`.`l` ON 1=1', ['real.cat.table', 'j.k.l']], // a quoted name after a real keyword still reads
    ['SELECT * FROM real.cat.table `from` JOIN a.b.c ON 1=1', ['real.cat.table', 'a.b.c']], // a quoted alias that spells a keyword
  ]
  for (const [sql, expected] of cases) assert.deepEqual(tables(sql), expected, sql)
})

test('nested block comments (Databricks SQL) end at the matching */, not the first one (QA r6)', () => {
  const cases: Array<[string, string[]]> = [
    ['SELECT 1 /* a /* b */ FROM fake.cat.table */ FROM real.cat.table', ['real.cat.table']], // QA's repro
    ['SELECT 1 /* a /* b /* c */ FROM fake.cat.t1 */ JOIN fake.cat.t2 */ FROM real.cat.table', ['real.cat.table']], // depth 3
    ['SELECT 1 /* a /* b */ FROM fake.cat.table', []], // unterminated nested: blanks to the end
    ['SELECT 1 /* a /* b FROM fake.cat.table', []],
    ["SELECT '/*' AS s FROM real.cat.table", ['real.cat.table']], // '/*' in a string is not an opener
    ['SELECT "/*" AS s FROM real.cat.table', ['real.cat.table']],
    ['SELECT `/*` AS s FROM real.cat.table', ['real.cat.table']], // nor in a backtick identifier
    ['SELECT 1 */ FROM real.cat.table', ['real.cat.table']], // */ at depth 0 is plain text
    ["SELECT 1 /* it's `x */ FROM real.cat.table", ['real.cat.table']], // quotes inside a comment are comment text
    ['SELECT 1 /* a /* b */ c */ /* d */ FROM real.cat.table', ['real.cat.table']], // siblings after a nest
  ]
  for (const [sql, expected] of cases) assert.deepEqual(tables(sql), expected, sql)
})
