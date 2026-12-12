// The ONE rule for the identity of an agent member (design-agents §6.3). The server stores a member's principal trimmed and lower-cased, for every kind
// (server/access.ts normalizePrincipal, then lower() in the INSERT), and the share dialog matches the rows it shows against the rows the server answers
// with the same function, so a person's "Data Team" and the stored "data team" are one member. Pure: imported by the server and by the browser.
// shared/memberPrincipal.test.ts holds the two together; change the rule here and nowhere else.

/** The longest canonical principal the server stores (and the share dialog accepts). Measured AFTER canonicalPrincipal: lower-casing can expand a string (`İ` becomes two UTF-16 units). */
export const MAX_PRINCIPAL_LENGTH = 256

/** A principal as the server stores it: trimmed, lower-cased (users and groups alike; inner spaces are kept). */
export function canonicalPrincipal(raw: string): string {
  return raw.trim().toLowerCase()
}

/** The identity of a member: its kind and its canonical principal. Equal identities are the same member. */
export function memberIdentity(m: { kind: string; principal: string }): string {
  return `${m.kind}:${canonicalPrincipal(m.principal)}`
}
