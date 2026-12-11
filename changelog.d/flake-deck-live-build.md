### Fixed

- **The live slide build and the sidebar peek stop failing intermittently.** The deck's live frame only painted after a
  "pronto" from the iframe, and that notice could get lost when the template arrived in the middle of the build and swapped
  the document: the slide stayed blank until the end. Now "pronto" carries the identifier of the document that sent it and
  the listener is registered before the iframe loads. In the sidebar, the collapsed panel kept capturing the pointer while
  sliding out; a pointer that arrived right after unpinning the sidebar never opened (or lost) the peek. The collapsed
  panel now ignores the pointer.
