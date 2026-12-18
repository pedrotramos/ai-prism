# Changelog fragments

Every pull request adds **one file here** instead of editing a release notes file.
At release time the fragments are folded into a new `docs/release/<version>-notes.md`
(listed in [`../index.md`](../index.md)) and deleted.

**Why:** with several PRs open at once, all of them editing the same
`## [Unreleased]` lines guaranteed a merge conflict on every rebase. A file per
PR keeps the "every change has a changelog entry" rule without that cost. The
CI gate still fails a PR that has neither a fragment nor an edit of a
`docs/release/*-notes.md` file (or of the root `CHANGELOG.md` pointer).

## Adding a fragment

1. Create `docs/release/upcoming_changes/<task-or-branch>.md`, for example `docs/release/upcoming_changes/W0-5.md`
   or `docs/release/upcoming_changes/fix-sidebar-scroll.md`. One file per PR; the name only has to be unique.
2. Use the same `### Section` headings as the notes files in `docs/release/`, with bullets under them:

   ```markdown
   ### Added

   - **Short title**: what changed for the user or the operator, and why it matters.
     Mention the file or setting when that helps (`server/foo.js`, `FOO_ENABLED`).

   ### Fixed

   - ...
   ```

   Allowed sections: `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`,
   `Security`, `Performance`, `Deploy notes` (`Notas de deploy` is accepted as
   an alias). Write the entries in the language the notes files use today.
3. Check it locally:

   ```bash
   node scripts/changelog-fragments.mjs check --files docs/release/upcoming_changes/<file>.md
   ```

A PR with no user- or operator-visible change can use the `skip-changelog`
label instead.

## Releasing

```bash
node scripts/changelog-fragments.mjs release 1.5.0 --dry-run   # preview the new notes file and index
node scripts/changelog-fragments.mjs release 1.5.0             # write it and delete the fragments
```

`release` merges every fragment, section by section, into
`docs/release/1.5.0-notes.md` (`## [1.5.0] - <today>`; `--date YYYY-MM-DD` to
override), adds the version at the top of `docs/release/index.md`, and deletes the
fragments. Commit the result together with the version bump.

## The CI gate

The `Changelog (G-cl)` job runs
`node scripts/changelog-fragments.mjs check --base <base> --head <head>`. It
passes when the PR adds or edits a valid fragment, or edits a
`docs/release/*-notes.md` file (or `CHANGELOG.md`) directly (release PRs, hotfixes). An invalid fragment, such as an unknown or
empty section, fails with the file name.
