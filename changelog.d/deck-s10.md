### Fixed

- **Small deck text is raised to a readable size**: footers, eyebrows and captions the model wrote under 13 px are now lifted to 13 px before the deck fit shrinks anything, unless the design system itself uses a smaller size, in which case that size is the floor. The slide-generation instructions state the same rule (`shared/slideFit`).
