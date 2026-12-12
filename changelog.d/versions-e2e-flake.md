### Fixed

- **What you type (or send) before the first load finishes is no longer lost.** The composer already appears while the boot
  is still fetching the catalog and the chat list; on finishing on a plain `#/chat` route, the boot opened "uma conversa nova" on
  top: it erased the draft typed in the meantime and, if the message had already been sent, reset the conversation and the id under the
  reply in progress (the boot closure's `streaming` guard is always the one from the first render). Now the boot preserves the
  draft and does not reapply the route when a turn is already in progress (`client/src/app/hooks/useSessions.ts`). It was the cause of the recurring
  timeout of the E2E "a refused chat edit shows one live notice" in CI under load; regression tests in
  `client/e2e/composer.spec.mjs` and `client/e2e/versions.spec.mjs`.
