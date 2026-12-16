### Fixed

- **A deck review fix can no longer silently drop or change a chart**: the content guard now reads each chart's type and data numbers and refuses a candidate that removes a chart (`figure_dropped`) or alters/adds one (`figure_changed`); resizing a chart with its height, width or size is still allowed. `server/deckReview.ts`, `server/deckReviewReasons.ts`.
