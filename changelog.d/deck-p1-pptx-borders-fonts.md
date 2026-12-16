### Fixed

- **`.pptx` export keeps one-sided borders and serif fonts**: a CSS rule on one side of a card (a `border-top` accent line, a left accent bar) used to be exported as a full box around it; each painted side is now a thin rectangle, and only a uniform border stays an outline. Text set through the design system's font tokens (`'Serif Face', system-ui, …, sans-serif`) used to come out as Arial in every serif design system; the font class is now taken from the first family of the stack.
