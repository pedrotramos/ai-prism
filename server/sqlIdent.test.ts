// A30-2 r5: the shared SQL identifier tokenizer. Parts keep their boundaries: a backticked part is ONE identifier even with dots in it.
//   node --test server/sqlIdent.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { readSqlName } from './sqlIdent.ts'
import { genieSqlTableRefs, genieSqlTables } from './domains/chat/citations.ts'

const read = (s: string, at = 0) => readSqlName(s, at)

test('readSqlName: unquoted, quoted, escaped, mixed and spaced parts keep their boundaries', () => {
  assert.deepEqual(read('a.b.c'), { parts: ['a', 'b', 'c'], end: 5, malformed: false })
  assert.deepEqual(read('`a.b`.c')?.parts, ['a.b', 'c'])
  assert.deepEqual(read('`a`.`b``x`.c')?.parts, ['a', 'b`x', 'c'])
  assert.deepEqual(read('`my table`.b')?.parts, ['my table', 'b'])
  assert.deepEqual(read('a . b\n.\tc')?.parts, ['a', 'b', 'c'])
  assert.deepEqual(read('`a`.b.`c` x')?.parts, ['a', 'b', 'c'])
  assert.equal(read('a.b.c x')?.end, 5, 'stops at anything else')
})

test('readSqlName: a dangling dot, an unterminated quote and a part that starts with nothing usable are malformed; no name at all is null', () => {
  assert.equal(read('a.b.c.')?.malformed, true)
  assert.equal(read('a.b.c .')?.malformed, true)
  assert.equal(read('a.b.c.-y')?.malformed, true)
  assert.equal(read('`a.b')?.malformed, true)
  assert.equal(read('(select 1)'), null)
  assert.equal(read('1abc'), null)
  assert.equal(read(''), null)
})

test('genieSqlTableRefs keeps part boundaries; genieSqlTables re-quotes a part that is not a plain identifier, so the string is unambiguous', () => {
  assert.deepEqual(genieSqlTableRefs('SELECT * FROM `a.b`.c'), [['a.b', 'c']])
  assert.deepEqual(genieSqlTables('SELECT * FROM `a.b`.c'), ['`a.b`.c'])
  assert.deepEqual(genieSqlTableRefs('SELECT * FROM `a`.`b``x`.c'), [['a', 'b`x', 'c']])
  assert.deepEqual(genieSqlTableRefs('SELECT * FROM a.b.c x JOIN d.e.f y ON 1=1 JOIN g.h.i'), [['a', 'b', 'c'], ['d', 'e', 'f'], ['g', 'h', 'i']])
  assert.deepEqual(genieSqlTables('select * from A.B.C'), ['A.B.C'])
  assert.deepEqual(genieSqlTableRefs("SELECT 'FROM x.y.z' -- FROM p.q.r\n /* JOIN s.t.u */"), [])
  assert.deepEqual(genieSqlTableRefs('SELECT * FROM a.b.c.d'), [], 'more than three parts is not a table')
})
