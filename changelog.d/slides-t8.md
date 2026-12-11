### Added

- **Visual review feedback in the deck studio and the chat.** While a deck is built and reviewed, each slide on the rail carries a chip that follows the review (building, checking, fixing, then ok, fixed or "n alerts"), and the studio shows a banner ("Building slides (n of total)", then "Reviewing the deck visually: you can browse, editing is back when it finishes"). During the review the editor is off; slide navigation, the rail and Present stay free, and the studio never moves the user off the slide they chose. A finished review is summarised in the studio and in the chat card from the persisted review counts, listing each alert left as slide number, rule and the element's text snippet (the review now persists up to 20 leftover findings with the deck; telemetry and logs stay counts-only; older decks show the rule counts); a review with alerts left or slides skipped is shown as a warning, never as success, and a review that could not run says the deck was delivered without verification (nothing is shown when the review is off). Texts in Portuguese, English and Spanish.

### Changed

- **Cost breakdown names the deck visual review.** `/cost` lists the `deck_review` calls under "Deck visual review" instead of in "Other".
