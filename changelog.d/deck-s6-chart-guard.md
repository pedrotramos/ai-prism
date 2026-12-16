### Fixed

- **A deck review fix can no longer silently drop or change a chart**: the content guard now reads each chart the renderer draws (its type, category labels, series names and values) and refuses a candidate that removes one (`figure_dropped`, also when the placeholder is moved to a tag the renderer ignores) or alters or adds one (`figure_changed`); resizing a chart, its number format and colours, and moving it between containers are still allowed. `server/deckReview.ts`, `server/deckReviewReasons.ts`.
