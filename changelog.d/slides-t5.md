### Changed

- **Each slide sees the design system example of its own type.** A cover slide gets the design system's cover, a closing
  slide gets its closing, and so on (at most 3 examples per slide, up to 12 thousand characters each). The type comes
  from the card title, in Portuguese, English or Spanish, or from a label recorded at import: a design system whose
  cards have no type gets the types in a single cheap call at import. The first content slide is generated first (it is
  the style anchor for the others), and the cover comes right after.
- **A template that only varies the surface keeps its own.** When a design system's cover is a dark `body` and the other
  slides are light, the slide generated from that cover carries the example's own background, color and spacing.

### Added

- **Visual review prompts.** The fix request (verifier findings plus the slide HTML, quoted as data) and the vision
  request (including the light logo on a light background) are ready for the review loop.

### Security

- **A slide template's CSS does not make the browser fetch external URLs.** The surface that a design system example
  passes to the slide only accepts plain values, known functions (`var`, `calc`, colors, gradients) and `data:` URLs;
  `url()` written with CSS escapes (`u\72l(`), `image-set()`, `src()`, `expression()` and the like are discarded.
- **A slide cannot request an external image through a CSS variable.** The surface copied from an example can only use
  `var()` with names that the design system itself defines; a custom property (`--x`) whose value fetches a URL that is
  not `data:` is removed from the slide, from the design system CSS and from `style` attributes, in any HTML form (quoted,
  unquoted, in any case; names and values read with CSS escapes decoded); and version 2 slide documents (preview, editing
  and live build) only accept `data:` images, fonts and media, with no connections.
- **HTML character references do not hide an external URL.** `style` attributes are decoded with the full HTML5 table
  (names such as `&lpar;` and `&colon;`, the legacy forms without a semicolon, and numeric ones), and a custom property
  that still holds an undecoded reference is removed.
- **Control characters and references that do not decode drop the whole `style` attribute.** Nothing is swapped and
  restored later: a `style` attribute with a C0 control character (raw, as `&#1;` or as the CSS escape `\1`) or with a
  character reference that does not decode is removed entirely, and a `<style>` block with a control character loses all
  of its CSS. Normal styles (tab, line breaks, `&quot;`, `&amp;`) stay identical.
- **CSS escapes follow the specification limit.** An escape has at most 6 hexadecimal digits; `\000000a` is the null
  character followed by a literal `a` and also drops the `style` attribute or empties the `<style>` block. The CSS
  generated from the design system tokens (including the `@font-face`) goes through the same protection in full.
