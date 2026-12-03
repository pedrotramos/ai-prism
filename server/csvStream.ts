// The CSV pass-through of the full Genie export (item 34). Bytes in (the chunks of a Statement Execution result, concatenated as they are:
// only chunk 0 has the header), bytes out for the browser:
//   - an RFC 4180 state machine over raw bytes (every byte it acts on is ASCII, so a UTF-8 sequence split between two chunks is safe);
//   - ONE UTF-8 BOM at the start (an input BOM is dropped, never doubled);
//   - the formula guard: a field of a STRING column (or of a column whose type is unknown) that starts with = + - @ TAB or CR gets a
//     leading ' (inside the quotes for a quoted field). A numeric column is never touched: -5 stays -5. The header row is never touched.
//   - the byte cap, enforced at a ROW boundary (the file always ends cleanly); `stats.truncated` says it was cut;
//   - back-pressure comes for free from stream.pipeline: the Transform holds one row at most (capped by maxRowBytes), never the file.
import { Transform } from 'node:stream'
import type { TransformCallback } from 'node:stream'

export interface CsvColumn {
  name: string
  type?: string
}
export interface CsvGuardStats {
  /** data rows written (the header is not a row) */
  rows: number
  /** bytes written, BOM included */
  bytes: number
  /** the byte cap cut the file */
  truncated: boolean
}
export interface CsvGuardOptions {
  columns: CsvColumn[]
  /** stop at the last whole row that fits in this many output bytes (BOM included) */
  maxBytes?: number
  /** one row may not be larger than this (default 16 MiB): the Transform buffers a row, never more */
  maxRowBytes?: number
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const DEFAULT_MAX_ROW_BYTES = 16 * 1024 * 1024
const QUOTE = 0x22
const COMMA = 0x2c
const LF = 0x0a
const CR = 0x0d
const FORMULA = new Set([0x3d /* = */, 0x2b /* + */, 0x2d /* - */, 0x40 /* @ */, 0x09 /* TAB */, CR])
const TICK = 0x27

const STRING_TYPES = /^(string|varchar|char)\b/i

/** A column is guarded unless its type is known and is not a text type (the safe default for an unknown one). */
export function isStringColumn(type?: string): boolean {
  if (typeof type !== 'string' || !type.trim()) return true
  return STRING_TYPES.test(type.trim())
}

// parser states (no `enum`: Node runs this file with type stripping)
const S = {
  FieldStart: 0,
  Unquoted: 1,
  QuotedStart: 2, // just after the opening quote: the first content byte decides the guard
  Quoted: 3,
  QuoteInQuoted: 4, // a quote inside quotes: an escaped quote or the end of the field
} as const
type State = (typeof S)[keyof typeof S]

export class CsvGuard extends Transform {
  readonly stats: CsvGuardStats = { rows: 0, bytes: 0, truncated: false }
  private readonly guarded: boolean[]
  private readonly maxBytes: number
  private readonly maxRowBytes: number
  private state: State = S.FieldStart
  private col = 0
  private row = 0 // 0 = the header
  private pendingCR = false // a CR at the start of a field, waiting for the byte after it
  private started = false
  private done = false
  private rowBuf: number[] = []
  private rowParts: Buffer[] = []
  private rowLen = 0

  constructor(opts: CsvGuardOptions) {
    super()
    this.guarded = opts.columns.map((c) => isStringColumn(c.type))
    this.maxBytes = opts.maxBytes && opts.maxBytes > 0 ? opts.maxBytes : Infinity
    this.maxRowBytes = opts.maxRowBytes && opts.maxRowBytes > 0 ? opts.maxRowBytes : DEFAULT_MAX_ROW_BYTES
  }

  private guardsColumn(): boolean {
    return this.row > 0 && (this.col >= this.guarded.length ? true : this.guarded[this.col] === true)
  }

  private put(b: number): void {
    this.rowLen++
    this.rowBuf.push(b)
    if (this.rowBuf.length >= 8192) this.spill()
  }

  private spill(): void {
    if (!this.rowBuf.length) return
    this.rowParts.push(Buffer.from(this.rowBuf))
    this.rowBuf = []
  }

  private endOfRow(): void {
    this.spill()
    const out = this.rowParts.length === 1 ? this.rowParts[0]! : Buffer.concat(this.rowParts)
    this.rowParts = []
    this.rowLen = 0
    const isData = this.row > 0
    if (!this.started) {
      this.started = true
      this.stats.bytes += BOM.length
      this.push(BOM)
    }
    if (isData && this.stats.bytes + out.length > this.maxBytes) {
      this.stats.truncated = true
      this.done = true
      return
    }
    this.stats.bytes += out.length
    if (isData) this.stats.rows++
    this.push(out)
    this.row++
    this.col = 0
    this.state = S.FieldStart
  }

  private feed(b: number): void {
    // a CR that opened a field is a line terminator only when an LF follows; otherwise it is data (and guarded)
    if (this.pendingCR) {
      this.pendingCR = false
      if (b === LF) {
        this.put(CR)
        this.put(LF)
        return this.endOfRow()
      }
      if (this.guardsColumn()) this.put(TICK)
      this.put(CR)
      this.state = S.Unquoted
    }
    switch (this.state) {
      case S.FieldStart:
        if (b === QUOTE) {
          this.put(b)
          this.state = S.QuotedStart
        } else if (b === COMMA) {
          this.put(b)
          this.col++
        } else if (b === LF) {
          this.put(b)
          this.endOfRow()
        } else if (b === CR) {
          this.pendingCR = true
        } else {
          if (FORMULA.has(b) && this.guardsColumn()) this.put(TICK)
          this.put(b)
          this.state = S.Unquoted
        }
        break
      case S.Unquoted:
        if (b === COMMA) {
          this.put(b)
          this.col++
          this.state = S.FieldStart
        } else if (b === LF) {
          this.put(b)
          this.endOfRow()
        } else {
          this.put(b)
        }
        break
      case S.QuotedStart:
        if (b === QUOTE) {
          this.put(b)
          this.state = S.QuoteInQuoted
        } else {
          if (FORMULA.has(b) && this.guardsColumn()) this.put(TICK)
          this.put(b)
          this.state = S.Quoted
        }
        break
      case S.Quoted:
        this.put(b)
        if (b === QUOTE) this.state = S.QuoteInQuoted
        break
      case S.QuoteInQuoted:
        if (b === QUOTE) {
          this.put(b)
          this.state = S.Quoted
        } else if (b === COMMA) {
          this.put(b)
          this.col++
          this.state = S.FieldStart
        } else if (b === LF) {
          this.put(b)
          this.endOfRow()
        } else if (b === CR) {
          this.put(b) // the CR of a CRLF after a closing quote
          this.state = S.Unquoted
        } else {
          this.put(b)
          this.state = S.Unquoted
        }
        break
    }
  }

  // The first bytes are held until the BOM question is settled: a source BOM may arrive in pieces (EF | BB BF), and a prefix that turns out not
  // to be a BOM is data and goes through the parser untouched.
  private head: Buffer = Buffer.alloc(0)
  private bomDecided = false

  private consume(buf: Buffer): Error | null {
    for (let i = 0; i < buf.length; i++) {
      this.feed(buf[i]!)
      if (this.done) break
      if (this.rowLen > this.maxRowBytes) return new Error('row_too_large')
    }
    return null
  }

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    if (this.done) return cb()
    let buf = chunk
    if (!this.bomDecided) {
      const all = Buffer.concat([this.head, chunk])
      const n = Math.min(all.length, BOM.length)
      if (!all.subarray(0, n).equals(BOM.subarray(0, n))) {
        this.bomDecided = true // not a BOM: all of it is data
        this.head = Buffer.alloc(0)
        buf = all
      } else if (all.length >= BOM.length) {
        this.bomDecided = true // a BOM: dropped, the output gets its own, once
        this.head = Buffer.alloc(0)
        buf = all.subarray(BOM.length)
      } else {
        this.head = all // still a possible BOM (a prefix of it): wait for more bytes
        return cb()
      }
    }
    cb(this.consume(buf))
  }

  _flush(cb: TransformCallback): void {
    if (!this.bomDecided && this.head.length) {
      // the input ended inside what could have been a BOM: those bytes are data
      this.bomDecided = true
      const held = this.head
      this.head = Buffer.alloc(0)
      const err = this.consume(held)
      if (err) return cb(err)
    }
    if (!this.done) {
      // a last row with no terminator
      if (this.pendingCR) {
        this.pendingCR = false
        this.put(CR)
      }
      if (this.rowBuf.length || this.rowParts.length) this.endOfRow()
      else if (!this.started) {
        this.started = true
        this.stats.bytes += BOM.length
        this.push(BOM)
      }
    }
    cb()
  }
}
