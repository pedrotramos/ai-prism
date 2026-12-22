// The SHAPE check of the stored Genie SQL (item 34, D30): is this text exactly ONE SELECT / WITH ... SELECT statement?
//
// This is NOT the security boundary. Read-only is enforced by Databricks: the export statement runs with a token downscoped to
// `sql:restricted-query` (server/domains/genie/genieReadOnlyToken.ts, tests in genieExport.test.ts). What is checked here is only that the text the export will
// send is one query, so a second statement can never ride along and the answer's own SQL is what runs. A statement that has a side effect but
// IS a single SELECT (`SELECT create_file(...)`, `SELECT * INTO ...`) passes on purpose: it is Databricks' restricted session that refuses it,
// and the tests that prove it are the route tests with a mocked restricted-scope failure, not these.
//
//   node --test server/readOnlySql.test.ts
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import * as mod from './readOnlySql.ts'
const { isSingleSelectStatement } = mod as unknown as { isSingleSelectStatement: (sql: unknown) => boolean }

// [sql, is it one SELECT / WITH ... SELECT statement, why]
const TABLE: [sql: string, expected: boolean, why: string][] = [
  // ---- more than one statement, or not a query at all
  ['SELECT 1; SELECT 2', false, 'two statements'],
  ['SELECT 1;;', false, 'two semicolons'],
  ['SELECT 1; ;', false, 'two semicolons, spaced'],
  ['; SELECT 1', false, 'leading semicolon'],
  ['SELECT 1; DELETE FROM t', false, 'a second statement'],
  ['SELECT 1 /* x */ ; DELETE FROM t', false, 'comment before the separator'],
  ['SELECT 1; CALL proc()', false, 'CALL as a second statement'],
  ['', false, 'empty'],
  ['   \n\t ', false, 'blank'],
  ['-- only a comment', false, 'only a comment'],
  ['DROP TABLE x', false, 'DROP'],
  ['INSERT INTO t SELECT 1', false, 'INSERT'],
  ['DELETE FROM t', false, 'DELETE'],
  ['UPDATE t SET a = 1', false, 'UPDATE'],
  ['EXPLAIN SELECT 1', false, 'EXPLAIN'],
  ['SHOW TABLES', false, 'SHOW'],
  ['USE CATALOG x', false, 'USE'],
  ['COPY INTO t FROM s', false, 'COPY'],
  ['CALL proc()', false, 'CALL'],
  ['EXECUTE IMMEDIATE \'SELECT 1\'', false, 'EXECUTE IMMEDIATE'],
  // ---- QA r2: line terminators and quote forms the scanner and the engine could read differently
  ['SELECT 1 -- comment\r; DELETE FROM t', false, 'QA r2: CR ends a line comment'],
  ['SELECT 1 -- comment\r\n; DELETE FROM t', false, 'CRLF'],
  ['SELECT 1 -- comment ; DELETE FROM t', false, 'U+2028'],
  ['SELECT 1 -- comment ; DELETE FROM t', false, 'U+2029'],
  ['SELECT 1 -- comment\u0085; DELETE FROM t', false, 'U+0085 NEL'],
  ['SELECT $$ /* $$; DELETE FROM t; /* */', false, 'QA r2: comment opener inside dollar quoting'],
  ['SELECT $tag$ x $tag$', false, 'tagged dollar quote: unknown quote form'],
  ['SELECT $1', false, '$ alone'],
  ['SELECT 1\u0000', false, 'NUL'],
  ['SELECT\u000b1', false, 'VT'],
  ['SELECT\f1', false, 'FF'],
  ['SELECT 1\u0007', false, 'BEL'],
  ['SELECT 1\u001b[0m', false, 'ESC'],
  ['SELECT 1\u007f', false, 'DEL'],
  ["SELECT 'a\u0000b' AS s", false, 'NUL even inside a string'],
  ['SELECT ção FROM t', false, 'non-ASCII bare word'],
  ['SELECT 1', false, 'NBSP as a separator'],
  ['SELECT​1', false, 'zero-width space'],
  ['SELECT 1 \\', false, 'backslash outside a string'],
  ['SELECT 1 # comment', false, 'hash comment form'],
  ['SELECT {1}', false, 'brace'],
  ['SELECT @x', false, 'at sign'],
  ['SELECT 1 /* a /* b */ ; DELETE FROM t /* c */', false, 'nested block comment: ambiguous'],
  ['SELECT 1 /* never closed', false, 'unterminated block comment'],
  ["SELECT 'never closed", false, 'unterminated string'],
  ['SELECT `never closed', false, 'unterminated quoted name'],
  ["SELECT '\\'; DELETE FROM t; --'", false, 'backslash-quote'],
  ['SELECT "\\"; DELETE FROM t; --"', false, 'backslash-double-quote'],
  ["SELECT '\\\\\\'; DELETE FROM t; --'", false, 'odd run of backslashes before the quote'],
  // ---- QA r1 B1: DML behind a CTE is refused by SHAPE (the main query of a WITH must be a SELECT), not by a list of words
  ['WITH c AS (SELECT 1) DELETE FROM target', false, 'CTE then DELETE'],
  ['with c as (select 1) delete from t', false, 'CTE then delete, lower case'],
  ['WITH c AS (SELECT 1) INSERT INTO t SELECT * FROM c', false, 'CTE then INSERT'],
  ['WITH c AS (SELECT 1) UPDATE t SET a = 1', false, 'CTE then UPDATE'],
  ['WITH c AS (SELECT 1) MERGE INTO t USING c ON 1=1 WHEN MATCHED THEN DELETE', false, 'CTE then MERGE'],
  ['WITH c AS (SELECT 1) CREATE TABLE t AS SELECT 1', false, 'CTE then CREATE'],
  ['WITH c AS (SELECT 1)\nDeLeTe FROM t', false, 'mixed case across a newline'],
  ['WITH a AS (WITH b AS (SELECT 1) SELECT * FROM b) DELETE FROM t', false, 'nested CTE then DELETE'],
  ['WITH a AS (WITH b AS (SELECT 1) SELECT * FROM b) INSERT INTO t SELECT * FROM a', false, 'nested CTE then INSERT'],
  ['WITH a AS (SELECT 1), b AS (SELECT 2) UPDATE t SET x = 1', false, 'two CTEs then UPDATE'],
  ['WITH RECURSIVE a AS (SELECT 1) DELETE FROM t', false, 'RECURSIVE CTE then DELETE'],
  ['WITH c AS (SELECT 1) /* hide */ DELETE /* hide */ FROM t', false, 'comments around the keyword'],
  ['WITH', false, 'WITH alone'],
  ['WITH a', false, 'WITH, a name and nothing else'],
  ['WITH a AS', false, 'WITH, a name, AS and nothing else'],
  ['WITH a AS (SELECT 1', false, 'unbalanced parenthesis'],
  ['WITH a AS (SELECT 1))', false, 'extra closing parenthesis'],
  ['WITH a AS (SELECT 1)', false, 'a CTE list with no main query'],
  ['WITH a AS (SELECT 1),', false, 'a dangling comma'],
  // ---- what Genie really writes
  ['SELECT 1', true, 'plain'],
  ['select * from t', true, 'lower case'],
  ['WITH a AS (SELECT 1) SELECT * FROM a', true, 'CTE'],
  ['WITH a AS (WITH b AS (SELECT 1) SELECT * FROM b) SELECT * FROM a', true, 'nested CTE'],
  ['WITH a AS (SELECT 1), b AS (SELECT 2) SELECT * FROM a, b', true, 'two CTEs'],
  ['WITH RECURSIVE a AS (SELECT 1) SELECT * FROM a', true, 'RECURSIVE'],
  ['WITH a (x, y) AS (SELECT 1, 2) SELECT x, y FROM a', true, 'CTE with a column list'],
  ['WITH `my cte` AS (SELECT 1) SELECT * FROM `my cte`', true, 'CTE with a quoted name'],
  ['WITH a AS (SELECT 1) SELECT * FROM a UNION ALL SELECT 2', true, 'UNION after a CTE'],
  ['SELECT 1;', true, 'one trailing semicolon'],
  ['SELECT 1;\n', true, 'trailing semicolon and newline'],
  ['SELECT 1 ; -- trailing comment', true, 'semicolon then a comment'],
  ['SELECT 1; /* c */', true, 'semicolon then a block comment'],
  ['  /* c */ -- x\nSELECT 1', true, 'comments before'],
  ['SELECT 1 -- ; DELETE FROM t', true, 'a keyword in a line comment'],
  ['SELECT 1 -- ; DELETE\r\n, 2', true, 'a CRLF line comment ends cleanly'],
  ['SELECT 1 /* ; DELETE FROM t */', true, 'a keyword in a block comment'],
  ['SELECT 1 /*+ BROADCAST(t) */ FROM t', true, 'a hint'],
  ["SELECT ';' AS x", true, 'semicolon in a string'],
  ["SELECT 'a''b; DELETE' AS x", true, 'doubled quote and keyword in a string'],
  ["SELECT * FROM t WHERE action = 'delete'", true, 'keyword as a value'],
  ['SELECT `a;b`, `delete`, `update` FROM t', true, 'keywords as quoted names'],
  ['SELECT update_date, deleted_at, insert_ts, merge_key FROM t', true, 'keywords as part of longer words'],
  ['SELECT\t1\nFROM\tt', true, 'tab and newline'],
  ["SELECT '\\\\' AS bs", true, 'an even run of backslashes before the quote'],
  ["SELECT 'ção, açaí' AS s", true, 'non-ASCII inside a string'],
  ['SELECT `coluna ção` FROM t', true, 'non-ASCII inside a quoted name'],
  ['SELECT a::int, b:c, x[1], -y, a<>b, a!=b, a||b FROM t', true, 'operators and paths'],
  // ---- QA r3 non-blocking: a bare column named like a keyword is a column, not a refusal
  ['SELECT set FROM t', true, 'bare column `set`'],
  ['SELECT use FROM t', true, 'bare column `use`'],
  ['SELECT call FROM t', true, 'bare column `call`'],
  ['SELECT copy FROM t', true, 'bare column `copy`'],
  ['SELECT set, use, call, copy, into_x, merge FROM t', true, 'several of them'],
  // ---- D30: single SELECTs with side effects PASS the shape check by design; Databricks' restricted session is what stops them
  ["SELECT create_file(content => 'data', destination_path => '/Volumes/c/s/v/x.txt', if_file_exists => 'overwrite')", true, 'QA r3: create_file'],
  ["SELECT copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')", true, 'QA r3: copy_file'],
  ["SELECT try_copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')", true, 'QA r3: try_copy_file'],
  ['SELECT * INTO t2 FROM t', true, 'SELECT ... INTO is one SELECT as far as shape goes'],
  ["SELECT reflect('java.lang.Runtime', 'getRuntime')", true, 'reflect'],
  ['SELECT * FROM (SELECT 1) TRUNCATE TABLE t', true, 'garbage after a SELECT is Databricks\' parse error, not a second statement'],
  ['SELECT 1 GRANT SELECT ON t TO u', true, 'same'],
]

test('shape check: the table of what is ONE SELECT / WITH ... SELECT statement and what is not', () => {
  const wrong = TABLE.filter(([sql, expected]) => isSingleSelectStatement(sql) !== expected).map(([sql, expected, why]) => `${expected ? 'REFUSED a good one' : 'ACCEPTED a bad one'}: ${why}: ${JSON.stringify(sql).slice(0, 100)}`)
  assert.deepEqual(wrong, [])
  for (const v of [null, undefined, 42, {}, [], true]) assert.equal(isSingleSelectStatement(v), false)
})

test('the module is a shape check and says so: no list of denied words, no `isReadOnlySql` that would promise more than it does', () => {
  assert.equal('isReadOnlySql' in mod, false, 'the old name promised read-only; read-only is Databricks\' job (sql:restricted-query)')
  const src = fs.readFileSync(new URL('./readOnlySql.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /DENIED_WORDS|DENY_WORDS|FORBIDDEN|BLOCKLIST/i)
  assert.doesNotMatch(src, /['"](truncate|insert|delete|update|merge|grant|revoke|reflect)['"]/, 'no keyword list of any kind')
  assert.match(src, /NOT the security boundary|not the security boundary/i, 'the header says what this is and is not')
})

// --- merged from readOnlySql.qa.test.ts (QA round; kept verbatim, wrapped so its helpers stay scoped) ---
describe('qa', () => {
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

for (const [name, sql] of [
  ['create_file writes caller-selected content to a volume', "SELECT create_file(content => 'data', destination_path => '/Volumes/c/s/v/x.txt', if_file_exists => 'overwrite')"],
  ['copy_file writes a source file to a caller-selected destination', "SELECT copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')"],
  ['try_copy_file writes a source file to a caller-selected destination', "SELECT try_copy_file(to_file('/Volumes/source/data/input.csv'), destination => '/Volumes/target/data/output.csv')"],
] as const) {
  test(`shape check: ${name} is ONE select, so it passes by design; Databricks' restricted session is what refuses it`, () => {
    assert.equal(isSingleSelectStatement(sql), true)
  })
}
})
