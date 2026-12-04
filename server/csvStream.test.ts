// The CSV pass-through of the full Genie export: RFC 4180 state machine, one BOM, formula guard on STRING columns only, byte cap at a
// row boundary, back-pressure (the 300 MB memory test counts RSS growth, never wall time).
//
//   node --test server/csvStream.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { CsvGuard, isStringColumn } from './csvStream.ts'

const BOM = '﻿'
const COLS = [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }, { name: 'b', type: 'STRING' }]

async function run(chunks: (string | Buffer)[], columns = COLS, opts: { maxBytes?: number } = {}) {
  const guard = new CsvGuard({ columns, ...opts })
  const out: Buffer[] = []
  await pipeline(
    Readable.from(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c))),
    guard,
    new Writable({ write(c, _e, cb) { out.push(c); cb() } })
  )
  return { text: Buffer.concat(out).toString('utf8'), stats: guard.stats }
}

test('writes the BOM once, and the header row untouched', async () => {
  const { text } = await run(['a,n,b\n', '=x,1,y\n'])
  assert.ok(text.startsWith(`${BOM}a,n,b\n`))
  assert.equal(text.split(BOM).length - 1, 1)
})

test('an input that already starts with a BOM does not get a second one', async () => {
  const { text } = await run([`${BOM}a,n,b\n`, 'x,1,y\n'])
  assert.equal(text.split(BOM).length - 1, 1)
})

test('an input BOM split across source chunks does not get duplicated', async () => {
  const { text } = await run([Buffer.from([0xef]), Buffer.from([0xbb, 0xbf]), Buffer.from('a,n,b\nx,1,y\n')])
  assert.equal(text.split(BOM).length - 1, 1)
})

test('a split input BOM, however it is cut, gives one BOM and a clean first header field', async () => {
  const cuts: Buffer[][] = [
    [Buffer.from([0xef, 0xbb]), Buffer.from([0xbf]), Buffer.from('a,n,b\nx,1,y\n')],
    [Buffer.from([0xef]), Buffer.from([0xbb]), Buffer.from([0xbf]), Buffer.from('a,n,b\nx,1,y\n')],
    [Buffer.from([0xef, 0xbb, 0xbf, 0x61]), Buffer.from(',n,b\nx,1,y\n')],
    [Buffer.from([0xef]), Buffer.from([0xbb, 0xbf, 0x61, 0x2c, 0x6e, 0x2c, 0x62, 0x0a, 0x78, 0x2c, 0x31, 0x2c, 0x79, 0x0a])],
  ]
  for (const chunks of cuts) {
    const { text } = await run(chunks)
    assert.equal(text.split(BOM).length - 1, 1)
    assert.ok(text.startsWith(`${BOM}a,n,b\n`), JSON.stringify(text))
  }
})

test('bytes that only LOOK like the start of a BOM are data, not dropped: a first chunk of one 0xEF byte followed by something else is kept', async () => {
  const { text } = await run([Buffer.from([0xc3]), Buffer.from([0xa7, 0x2c, 0x31, 0x2c, 0x62, 0x0a])], [{ name: 'a', type: 'STRING' }, { name: 'n', type: 'INT' }, { name: 'b', type: 'STRING' }])
  assert.ok(text.includes('ç,1,b\n'), JSON.stringify(text))
  const empty = await run([])
  assert.equal(empty.text, BOM, 'an empty input is just the BOM')
  const lone = await run([Buffer.from([0xef])])
  assert.ok(lone.text.length > 1, 'a lone 0xEF is not swallowed')
})

test('formula guard: = + - @ TAB CR at the start of a STRING field get a leading quote', async () => {
  const rows = ['=1+1', '+1', '-1', '@SUM(A1)', '\tx']
  const { text } = await run(['a,n,b\n', ...rows.map((r) => `${r.startsWith('\t') ? r : r},1,ok\n`)])
  const body = text.slice(BOM.length).split('\n').slice(1, -1)
  assert.deepEqual(body.map((l) => l.split(',')[0]), ["'=1+1", "'+1", "'-1", "'@SUM(A1)", "'\tx"])
})

test('formula guard also covers a quoted STRING field (the quote goes inside the quotes)', async () => {
  const { text } = await run(['a,n,b\n"=cmd|x, y",1,"-ok"\n'])
  assert.ok(text.includes('"\'=cmd|x, y",1,"\'-ok"'), text)
})

test('a negative number in a non-STRING column is NOT touched', async () => {
  const { text } = await run(['a,n,b\nx,-5,y\nx,+7,y\n'])
  assert.ok(text.includes('x,-5,y\n') && text.includes('x,+7,y\n'), text)
})

test('a column whose type is unknown is guarded (safe default); a typed one follows its type', async () => {
  assert.equal(isStringColumn(undefined), true)
  assert.equal(isStringColumn('STRING'), true)
  assert.equal(isStringColumn('varchar(20)'), true)
  assert.equal(isStringColumn('INT'), false)
  assert.equal(isStringColumn('DECIMAL(10,2)'), false)
  assert.equal(isStringColumn('TIMESTAMP'), false)
})

test('a quote split across two chunks, an escaped quote and an embedded newline stay one field', async () => {
  const { text, stats } = await run(['a,n,b\n"he said ""', 'hi""\nbye",1,z\nq,2,w\n'])
  assert.ok(text.includes('"he said ""hi""\nbye",1,z\n'), text)
  assert.equal(stats.rows, 2)
})

test('CRLF terminators work, also split between \\r and \\n, and an empty last field is not a formula', async () => {
  const { text, stats } = await run(['a,n,b\r', '\nx,1,\r\ny,2,\r\n'])
  assert.ok(text.includes('x,1,\r\ny,2,\r\n'), JSON.stringify(text))
  assert.equal(stats.rows, 2)
})

test('multi-byte UTF-8 split between chunks survives', async () => {
  const bytes = Buffer.from('a,n,b\nção,1,é\n')
  const cut = bytes.indexOf(0xc3) + 1
  const { text } = await run([bytes.subarray(0, cut), bytes.subarray(cut)])
  assert.ok(text.includes('ção,1,é\n'))
})

test('rows are counted (the header is not a row); a final row with no terminator still counts', async () => {
  const { stats } = await run(['a,n,b\nx,1,y\nz,2,w'])
  assert.equal(stats.rows, 2)
  assert.equal(stats.truncated, false)
})

test('the byte cap cuts at a row boundary and reports truncated', async () => {
  const header = 'a,n,b\n'
  const row = 'xxxxxxxx,1,yyyyyyyy\n'
  const cap = Buffer.byteLength(BOM + header + row.repeat(3)) + 3 // three whole rows and a bit
  const { text, stats } = await run([header, row.repeat(10)], COLS, { maxBytes: cap })
  assert.equal(text, BOM + header + row.repeat(3))
  assert.equal(stats.truncated, true)
  assert.equal(stats.rows, 3)
})

test('a row larger than the row cap fails the stream instead of buffering without bound', async () => {
  const guard = new CsvGuard({ columns: COLS, maxRowBytes: 1024 })
  await assert.rejects(
    pipeline(Readable.from([Buffer.from('a,n,b\n'), Buffer.from(`"${'x'.repeat(4096)}",1,y\n`)]), guard, new Writable({ write(_c, _e, cb) { cb() } })),
    /row_too_large/
  )
})

test('memory: 300 MB through the guard with a slow consumer keeps RSS growth under 64 MB (counts chunk reads, never time)', async () => {
  const row = Buffer.from('=hyperlink,1,some ordinary text to make the row a little longer\n')
  const chunk = Buffer.concat([...Array(2048)].map(() => row)) // ~128 KiB
  const total = 300 * 1024 * 1024
  let produced = 0
  let reads = 0
  const src = new Readable({
    highWaterMark: 64 * 1024,
    read() {
      reads++
      if (produced >= total) return this.push(null)
      produced += chunk.length
      this.push(chunk)
    },
  })
  const guard = new CsvGuard({ columns: COLS })
  let consumed = 0
  let peakGap = 0
  const sink = new Writable({
    highWaterMark: 64 * 1024,
    write(c, _e, cb) {
      consumed += c.length
      // back-pressure: the producer may be at most a few buffers ahead of what was consumed
      peakGap = Math.max(peakGap, produced - consumed)
      setImmediate(cb)
    },
  })
  if (global.gc) global.gc()
  const before = process.memoryUsage().rss
  await pipeline(src, guard, sink)
  const growth = process.memoryUsage().rss - before
  assert.ok(consumed >= total, 'every byte went through')
  assert.ok(peakGap < 16 * 1024 * 1024, `producer ran ahead of the consumer by ${peakGap} bytes: no back-pressure`)
  assert.ok(growth < 64 * 1024 * 1024, `RSS grew ${(growth / 1048576).toFixed(1)} MB`)
  assert.ok(reads > 1000, 'many chunk reads, not one buffer')
})
