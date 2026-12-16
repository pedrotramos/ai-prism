### Fixed

- **Made-up asset ids in generated decks snap to the real asset**: when the model wrote an asset's label or a semantic name (`Illustration Network`, `network-motif`) where the opaque id belongs, the art area rendered empty and the review stayed incomplete. After generation, and on the Studio tweak output before the review renders, each `data-ds-asset-id` now resolves to the real asset by label slug, then by the same kind plus word overlap; an id with no match has its `<img>` removed (`canonicalizeAssetIds` in `shared/deckPlaceholders.ts`).
