### Changed

- **Deck review refusals are visible**: the terminal `deck_slide_review` event and the stored review summary now carry `rejected`, the per-reason counts of fix candidates the review threw away (counts only, never slide or model text). `server/deckReview.ts`.
