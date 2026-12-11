### Fixed

- **A turn that only creates a deck no longer shows "Unity Catalog".** The step of any tool with no known family
  (such as `create_deck`) fell into "Unity Catalog" and got its chip and icon. Now only the
  `uc__*` tools are Unity Catalog; artifact ones (deck, document, spreadsheet) show the artifact icon, an unknown
  tool shows a neutral wrench, and neither adds a chip to the header
  (`client/src/components/message/logic.ts`).
