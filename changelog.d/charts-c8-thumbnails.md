### Added

- **Artifact preview thumbnails**: the cards in the Artifacts tab, the spreadsheet and document cards
  in chat and each row of the versions panel show the artifact's 16:9 thumbnail
  (`ArtifactThumbnail`, a lazy `<img>` from `thumbnailUrl`). Without a URL (`ARTIFACT_THUMBNAILS=off`),
  on error or on 204, the card keeps the type icon, without shifting the layout. No admin screen shows them.
