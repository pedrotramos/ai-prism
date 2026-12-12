### Security

- **The blocked-output log now names every host (md-exfil T10).** The host extractor for `url()` and `@import`
  now uses a real CSS tokenizer (strings, escapes, comments and bad-url per the specification), so escaped quotes
  or spaces inside `url()` no longer hide the host. Hosts cited in removed `on*` handlers are read
  with `new URL()`, covering userinfo, escaped slashes and single-label hosts. Telemetry only: the sanitizer output and the
  enforcement (CSP and sanitizers) do not change; the work is linear and remains bounded by the same size ceiling.

  Hosts from strings inside `image-set()`/`-webkit-image-set()` and from scheme-less handler URLs with a port,
  path or `localhost` (`//localhost:43143/p.png`) are now also logged; a comment inside an unquoted `url()`
  no longer produces a false host. When a work limit is reached (256 candidates or 2,048 characters per URL), the
  log entry carries `truncated: true`, indicating that hosts may be missing.
