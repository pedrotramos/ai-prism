// Byte-level ZIP writer for the archive-guard tests (server/domains/chat/archive/*.test.ts).
//
// Why hand-built: JSZip cannot write encrypted entries, symlinks, forged sizes,
// forged methods or overlapping central records, and those are exactly what the
// guard has to refuse. Nothing here is a committed binary fixture: every
// archive is built in memory by the test that needs it.
//
//   const zip = craftZip([{ name: 'a.txt', data: 'hello' }])
//   craftZip([{ name: 'x.txt', data: big, forgedUncompressedSize: 1024 }])
//   craftZip([{ name: 'ln', data: 'target', symlink: true }])
//   craftZip([{ name: 'e.txt', data: 'x', encrypted: true }])
//   craftZip([{ name: 'a.txt', data: 'x' }], { overlap: 2000 })   // 2000 central records -> entry 0's data
//
// benignZip() uses JSZip for the well-formed cases.
import zlib from 'node:zlib'
import JSZip from 'jszip'

const u16 = (n) => {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n & 0xffff)
  return b
}
const u32 = (n) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n >>> 0)
  return b
}

const asBuf = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(d ?? '', 'utf8'))

/**
 * @typedef {object} CraftEntry
 * @property {string} name
 * @property {Buffer|string} [data]                 raw (uncompressed) content
 * @property {0|8|number} [method]                  default 8 (DEFLATE); 0 = STORED; any other value is only written into the headers
 * @property {Buffer} [payload]                     bytes written as the entry data (default: derived from data+method)
 * @property {boolean} [encrypted]                  general-purpose bit 0
 * @property {boolean} [symlink]                    unix mode 0120777
 * @property {number} [mode]                        unix mode for externalFileAttributes (default regular file 0100644)
 * @property {boolean} [directory]                  a directory record (trailing slash is added)
 * @property {number} [forgedUncompressedSize]      value written in BOTH headers instead of the real size
 * @property {number} [forgedCompressedSize]
 * @property {number} [versionMadeByHost]           default 3 (unix)
 */

function entryBytes(e) {
  const raw = asBuf(e.data)
  const method = e.method ?? 8
  let payload = e.payload
  if (!payload) payload = method === 8 ? zlib.deflateRawSync(raw) : raw
  return { raw, method, payload }
}

function centralRecord({ flags, method, crc, csize, usize, name, mode, host, offset }) {
  return Buffer.concat([
    u32(0x02014b50), u16((host << 8) | 20), u16(20), u16(flags), u16(method), u16(0), u16(0x21),
    u32(crc), u32(csize), u32(usize), u16(name.length), u16(0), u16(0), u16(0), u16(0),
    u32(((mode << 16) >>> 0)), u32(offset), name,
  ])
}

/** Builds a ZIP archive. `opts.overlap` adds N extra central records that all point at entry 0. */
export function craftZip(entries, opts = {}) {
  const locals = []
  const centrals = []
  let offset = 0
  const written = []
  for (const e of entries) {
    const { raw, method, payload } = entryBytes(e)
    const name = Buffer.from(e.directory && !e.name.endsWith('/') ? `${e.name}/` : e.name, 'utf8')
    const crc = zlib.crc32(raw)
    const usize = e.forgedUncompressedSize ?? raw.length
    const csize = e.forgedCompressedSize ?? payload.length
    const flags = (e.encrypted ? 1 : 0) | 0x0800 // bit 11: UTF-8 names
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(flags), u16(method), u16(0), u16(0x21),
      u32(crc), u32(csize), u32(usize), u16(name.length), u16(0), name,
    ])
    const mode = e.directory ? 0o040755 : e.symlink ? 0o120777 : (e.mode ?? 0o100644)
    const host = e.versionMadeByHost ?? 3
    const central = centralRecord({ flags, method, crc, csize, usize, name, mode, host, offset })
    written.push({ central, offset, flags, method, crc, csize, usize, name, mode, host })
    locals.push(local, payload)
    offset += local.length + payload.length
    centrals.push(central)
  }
  for (let i = 0; i < (opts.overlap ?? 0); i++) {
    if (!written[0]) break
    // the same name (a different one would be a local/central mismatch), every record reading entry 0's local header and data
    const w = written[0]
    centrals.push(centralRecord({ ...w }))
  }
  const cd = Buffer.concat(centrals)
  const count = opts.entryCountOverride ?? centrals.length
  const eocd = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(count), u16(count), u32(cd.length), u32(offset), u16(0),
  ])
  return Buffer.concat([...locals, cd, eocd])
}

/** A well-formed archive built with JSZip: `files` is { 'dir/a.txt': 'text' | Buffer }. */
export async function benignZip(files, { compression = 'DEFLATE' } = {}) {
  const z = new JSZip()
  for (const [p, d] of Object.entries(files)) z.file(p, d)
  return Buffer.from(await z.generateAsync({ type: 'nodebuffer', compression }))
}

/** Minimal OOXML-shaped zips (docx / xlsx / pptx) that the real parsers accept, built with JSZip. */
export async function minimalDocx(text = 'Hello docx') {
  return benignZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  })
}

export async function minimalPptx(text = 'Hello pptx') {
  return benignZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'ppt/slides/slide1.xml': `<?xml version="1.0"?><p:sld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`,
  })
}

export async function minimalXlsx(text = 'Hello xlsx') {
  return benignZip({
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData></worksheet>`,
  })
}

/** A zip that inflates to `bytes` of zeros in one member (ratio ~1000): the classic bomb, built at test time. */
export function bombZip(bytes, name = 'bomb.txt') {
  return craftZip([{ name, data: Buffer.alloc(bytes) }])
}
