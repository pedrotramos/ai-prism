### Security

- **Foundation of the URL egress policy (base of the image/link leak fix, T1).** New shared
  module `shared/urlEgressPolicy` (client and server): validates the allowed-origins list
  (`EXTERNAL_ASSET_ORIGINS` and the admin's list; `https` only, no wildcard, IP, path, credentials, at most 32,
  never the app's, workspace's or Databricks's hosts), classifies an image's `src` with the browser's URL parser
  (suffix, subdomain, userinfo, port, trailing dot, `%2e`, protocol-relative, `file:` and `ftp:` are
  blocked) and lists the external hosts of a markdown or HTML. New `logEgress` (`server/egressLog.ts`) records
  `egress_blocked` with only the host (never path or query), with a per-user limit (`EGRESS_LOG_PER_MIN`,
  default 60). No behavior change yet: the next tasks wire up the policy.
