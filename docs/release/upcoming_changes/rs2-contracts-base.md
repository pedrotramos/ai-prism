### Added
- Typed contracts for the turn event stream and the per-user event stream (`shared/contracts/`), a `validateBody` middleware that answers 400 `invalid_body` with paths and codes only (never submitted values or caller-chosen keys), and a typed SSE parser. The client validates each turn frame (strict in tests, log-and-pass in production). No route, URL or behaviour change.
