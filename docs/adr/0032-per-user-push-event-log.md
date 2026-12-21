# ADR 0032: Per-user push is a durable event log plus per-instance polling

- **Status:** Accepted
- **Date:** 2026-12-20
- **Scope:** `server/db/userEvents.ts`, `server/domains/events/hub.ts`, `server/domains/events/routes.ts`, `server/migrations/0062_user_events.up.sql`,
  `shared/contracts/userEvents.ts`, `client/src/lib/userEvents.ts`

## Context

A scheduled task, a scheduled agent or a backgrounded turn can finish while the user has the app open in one or more tabs. Until now a tab learned it on
its next focus or reload. The app runs on one instance today but must work with several: an event produced on instance 2 has to reach a tab connected to
instance 1. Lakebase scales to zero, so an idle app must not keep the database awake (D52).

## Decision

**A producer writes a small event row in its own transaction (an outbox); each instance with connected tabs polls one cheap "heads" query and streams new rows
over SSE.**

- `user_events (user_email, seq, kind, payload)` and `user_event_heads (user_email, last_seq)`. The head row is bumped with `ON CONFLICT DO UPDATE`, which takes
  the row lock, so `seq` is in commit order and a cursor can never skip a row that commits late. Payloads are ids and statuses only.
- The producing instance pokes its own hub right after the commit (under a second). Every instance with subscribers runs ONE query per `EVENTS_POLL_MS`
  (default 3 s) through a definer function that returns only `(e-mail, seq)` for the e-mails it serves, then reads rows only for users whose head moved.
- Replay is by cursor (`Last-Event-ID`, else `?after=`) from the table; a swept cursor gets `resync gap`, a cursor beyond the head `resync reset`.
- The tab opens the stream only while visible and not idle, and a stream is rotated every 10 minutes, so reconnects rebalance instances and re-run auth.

## Consequences

- Works with 1 to N instances, no new service, no dedicated connection, fully reversible (`EVENTS_PUSH=0`, `EVENTS_POLL_MS=0`).
- Cross-instance latency is up to the poll period (3 s by default); the producing instance's own tabs hear it in under a second.
- With nobody connected the database is never touched.
- `LISTEN/NOTIFY` can replace the poll as a wake-up behind the same hub interface if a sub-second cross-instance need appears.
- Rejected: in-memory only (fails with more than one instance); `LISTEN/NOTIFY` only (not supported on pooled connections, lost while the listener is
  disconnected, and unknown whether an idle listener keeps the compute awake); Redis (a new service for a need the database already meets).
