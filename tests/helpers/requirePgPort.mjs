// DB tests must name their Postgres explicitly. They used to default PGPORT to 55432, the owner's persistent
// dev database (`npm run local:up`), so a run without the right env connected to it by accident.
export const PGPORT_REQUIRED_MESSAGE =
  'PGPORT is not set: DB tests need an explicit port (local dev: PGPORT=55432 after npm run local:up)'

/** The explicit PGPORT of the test database; throws (never defaults, never writes the env) when it is unset or blank. */
export function requirePgPort(env = process.env) {
  const port = String(env.PGPORT ?? '').trim()
  if (port === '') throw new Error(PGPORT_REQUIRED_MESSAGE)
  return env.PGPORT
}
