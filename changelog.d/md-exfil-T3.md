### Security

- **Admin card for external asset origins (md-exfil T3).** The Administrators tab gained the
  "Origens externas de recursos" card: the administrator adds, removes, and saves the `https` origins images, fonts, and
  stylesheets may load from. Each entry is validated on the client with the same rules as the
  server (no wildcard, `http`, path, IP, or platform hosts) and the origins the server refuses are
  listed. The card shows, read-only, the floor set by `EXTERNAL_ASSET_ORIGINS` and the current mode
  (`enforce` or `report`), and warns that an allowed origin may receive what the model writes into an image
  URL, that the change reaches the policy in about 15 s and only applies to pages loaded afterward, and that the origin
  allows only images, fonts, and stylesheets. Non-administrators do not see the card. Text in pt-BR, en, and es.
