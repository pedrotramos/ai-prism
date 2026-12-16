// HTTP Basic client authentication for an OAuth token endpoint (`client_secret_basic`, RFC 6749 §2.3.1): the client id and the client secret are each encoded with
// the application/x-www-form-urlencoded algorithm BEFORE they are joined with ':' and base64-encoded. A secret with ':', '%', '+', a space or a non-ASCII character
// is otherwise rejected as invalid_client. Used by the offline grant (server/scheduler/offlineGrant.ts) only: server/a2aOauth.ts keeps its own encoding, whose interoperability with arbitrary A2A peers is a separate question.

/** The form-urlencoded encoding of one value: unreserved `*-._` and alphanumerics stay, a space is `+`, everything else is %XX of its UTF-8 bytes. */
export function formUrlEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, '+')
}

/** The value of the Authorization header. */
export function basicAuthorization(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${formUrlEncode(clientId)}:${formUrlEncode(clientSecret)}`).toString('base64')}`
}
