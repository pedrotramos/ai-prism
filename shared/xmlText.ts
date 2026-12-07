// Text that ends up inside an XML part (an .xlsx workbook, a chart part) must hold only characters XML 1.0 allows: tab, LF, CR, U+0020-U+D7FF and
// U+E000-U+FFFD, plus astral code points as proper surrogate pairs. Anything else (C0 controls, lone surrogates, U+FFFE, U+FFFF) makes the part invalid and
// the workbook unreadable, so model-supplied text is stripped of it once, here, before it reaches a writer.
const XML_INVALID = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** The text without any character XML 1.0 forbids. */
export function stripXmlInvalid(text: string): string {
  return text.replace(XML_INVALID, '')
}

/** A deep copy of a JSON-like value with every string (not object keys) stripped of XML-invalid characters. */
export function stripXmlInvalidDeep<T>(value: T): T {
  if (typeof value === 'string') return stripXmlInvalid(value) as T
  if (Array.isArray(value)) return value.map((v) => stripXmlInvalidDeep(v)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[stripXmlInvalid(k)] = stripXmlInvalidDeep(v)
    return out as T
  }
  return value
}
