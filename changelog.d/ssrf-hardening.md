### Security

- **Web fetch no longer takes the process down on a synchronous connection failure**: the pinned DNS lookup of
  `web_fetch` (`server/web.js`, `pinnedLookup`) answered within the call itself. When `connect()`
  failed immediately (EHOSTUNREACH/ENETUNREACH, for example an IPv6-only host in a container with no IPv6 route),
  the socket emitted `'error'` before `http` registered the listener and Node exited. A prompt-induced
  `web_fetch` was enough to take the app down. Now the answer comes on the next tick and the request
  is rejected normally.
- **More IPv6 tunnel/translation prefixes blocked** (`blockedAddressReason`, `server/a2aGuard.js`):
  6to4 `2002::/16` and SIIT `::ffff:0:0/96` have the embedded IPv4 decoded and classified as in the
  `::ffff:` form (for example `2002:7f00:1::` → loopback, `2002:a9fe:a9fe::1` → metadata); Teredo `2001::/32`
  and local-use NAT64 `64:ff9b:1::/48` are refused. Applies to `web_fetch` and to the A2A guard.
- **MCP connection name no longer alters the gateway URL**: `externalMcpUrl` (`server/externalMcp.js`)
  encodes the name as a single segment, and `POST`/`DELETE /api/mcp/connections/:name` (and `/probe`)
  answer 400 `invalid_connection_name` to names with `/`, `\`, `?`, `#`, `%`, spaces or only dots.
  Existing names (`catálogo.schema.serviço` and old one-part names) stay the same.
