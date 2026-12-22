/** The lower-cased text after the last '.', or '' when there is none. */
export function fileExt(name = ''): string {
  const i = name.lastIndexOf('.')
  return i >= 0 ? name.slice(i + 1).toLowerCase() : ''
}
