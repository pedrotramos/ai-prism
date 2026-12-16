### Fixed

- **Deck charts no longer push their callouts off the slide**: a full-width chart sitting next to a column of callouts widened its cell and cut the callouts at the right edge. The deck fit now also sizes the chart's width to its cell (`data-w`, redrawn by the chart renderer), the same way it already sized its height, and it does so even when the slide looked clean (`shared/slideFit`).
