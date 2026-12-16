### Fixed

- **The exported .pptx keeps the slide's page color**: a deck whose design system paints the background on the page (cream, for example) exported as a white .pptx because only the `<section>` was read. The export now takes the first painted background from the section up through body and html (`client/src/lib/domToSlideOps.ts`); a section with its own background is unchanged.
