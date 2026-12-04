# Backfill of artifact versions (operations)

**English** · [Português (Brasil)](pt-BR/artifact-versions-backfill.md) · [Español](es/artifact-versions-backfill.md)

Since 2.0 an edit of a deck, spreadsheet or document keeps one identity and adds a numbered version. Before 2.0 a chat
edit created a **new copy**, so an artifact that was revised in the chat left a chain of duplicates. The owner-run command
below links those chains and gives every older artifact its first version. The app does not need it to work (an
unversioned artifact is sealed as v1 by its first versioned write), but until it runs the old duplicates stay visible in
the lists.

## What it does

- **Finds the chains** from `chat_tool_calls`: the `update_*` call's `deck_id`, `spreadsheet_id` or `document_id`, paired with the id
  the same answer stamped on its artifact block. Only that lineage links two rows. Two artifacts with the same title are
  never linked.
- **Keeps the newest row as the identity.** The older rows' current content is copied onto it as v1..vk (source
  `backfill`) and its own content is the next version. The older rows get `superseded_by`: they leave the lists, their chat cards
  say "older copy, open the current one", and they are **never merged or deleted**.
- **Gives every other unversioned artifact a v1** that is its current content.
- **Never renumbers.** A chain whose newest row already has versions (created since the upgrade, or sealed by an autosave) is only
  linked, with nothing copied onto it.
- **Never touches a locked artifact.** A chain with a member under a live edit lease is skipped and reported, and so is an
  unversioned artifact under a lease. The command sets no lease opt-out. Run it again once the edits end.
- **Never hides a copy in use.** If an older copy of a chain has versions of its own (someone saved or edited it since the
  upgrade), the whole chain is skipped and reported as `skippedActiveChains`: the user is still working on that copy, so
  leave it for them to resolve.
- **Leaves every head it touches idle.** A head whose edit lease lapsed can still show a stale "generating" or "reviewing"
  phase. The command resets that to idle on the heads it versions (and, for `--undo`, on the heads it restores), only when no
  lease is live, and counts it as `stalePhasesReset`. It never commits a touched head in any other phase.
- **Keeps the true lineage.** Each copied version records the version it was edited from (`base_version_no`), so a chain that
  branched (one source edited twice) shows both children based on the same version.
- **Skips an answer it cannot read.** If an answer's artifact tool calls and its artifact blocks do not pair one to one, that answer
  links nothing and is counted.

It prints counts only. It never writes an artifact's content or title to the terminal or the logs.

## Before you run it

1. Migration `0036_artifact_versions` is applied (`node scripts/migrate.mjs status`).
2. Take a Lakebase branch or a backup if the data matters: the command writes rows, although `--undo` restores them.
3. Run it as the deploying identity, a member of the owner role, off-hours. It reads every user's rows, which row-level
   security denies to the app role, so it refuses to run as the app's service principal.
4. It holds `ACCESS EXCLUSIVE` locks on the artifact tables, their versions, `chat_messages` and `chat_tool_calls` until it ends: every
   chat query waits meanwhile, which in practice pauses every chat. A dry run takes the same locks and rolls back, and every run
   prints `lockHeldMs`, how long they were held. **Run the dry run first. If it held the locks for more than 30 seconds, stop the
   app for `--apply`** (the maintenance procedure of the deploy docs) instead of relying on off-hours.

## Run

Dry run (the default): reports what it would do and writes nothing.

```bash
node scripts/migrate.mjs backfill-artifact-versions
```

Apply:

```bash
node scripts/migrate.mjs backfill-artifact-versions --apply
```

Undo:

```bash
node scripts/migrate.mjs backfill-artifact-versions --undo
```

Applying again is safe: it writes 0 rows when there is nothing left to do (`writes=0`).

## Reading the counts

| Count | Meaning |
|---|---|
| `chains` | chains that still have work to do |
| `linkOnlyChains` | of those, chains whose newest row already has versions: only linked |
| `olderRowsToLink` | older rows that get `superseded_by` |
| `headsToSeal` | artifacts that go from "unversioned" to their first version number |
| `versionsToWrite` | version rows to insert (the chains' history and the first versions) |
| `skippedLeasedChains`, `skippedLeasedRows` | skipped because an edit lease is live; run again later |
| `skippedActiveChains` | chains skipped because an older copy has versions of its own |
| `stalePhasesReset` | heads whose stale non-idle phase (no live lease) was reset to idle |
| `skippedMessages` | answers whose tool calls and artifact blocks do not pair one to one |
| `droppedEdges` | lineage links whose artifact is missing or in another chat |
| `keptHeads` | `--undo` only: artifacts kept (see below) |
| `lockHeldMs` | milliseconds the locks were held, in every mode |
| `writes` | rows written; always 0 in a dry run |

## Undo

`--undo` clears `superseded_by`, deletes the `backfill` versions and sets the artifacts it versioned back to unversioned, so the
database returns to its state before `--apply`. It **keeps** an artifact (`keptHeads`) that has a version of its own made after the
apply, whose backfill version a share lists, or that was autosaved since (the backfill version is then the only copy of what the
autosave replaced), because deleting those would lose content or leave a hole in its numbering or in a share. Its chain stays
linked. Like `--apply`, it skips an artifact or chain under a live edit lease and reports it. Undo also runs twice safely.

## If it stops

It runs in one transaction: an error, a cancel, a lost connection or a lock timeout (10 s to acquire the locks) leaves the database as it was. While it writes it switches off the two version triggers of the artifact tables inside that transaction; before it commits it checks that the version numbers have no gaps, that each latest version matches its row, that every touched head is idle, that the links are sound and that exactly those six triggers are on again, and it rolls back if any check fails. Run it again when the app is quiet.
