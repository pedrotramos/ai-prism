// The background of the live slide frame lands inside a stylesheet rule, next to the sizing variables: a value that is not a
// well-formed colour (an unbalanced `expression(`, a brace, a semicolon, `</style>`) would swallow or end that rule, and one
// that is balanced but not valid CSS (a unit on the wrong channel) is dropped by the browser and leaves the frame transparent.
// So it is matched against a strict allowlist, whole-string and case-insensitive; anything else falls back to the default.
// Accepted: hex (3/4/6/8 digits), CSS named colours, var(--token), and the RGB / HSL functions in their two valid syntaxes:
//   legacy   rgb(1, 2, 3)  rgba(1, 2, 3, .5)  hsl(210, 40%, 10%)  hsla(210deg, 40%, 10%, 50%)   (commas, nothing else)
//   modern   rgb(1 2 3)    rgb(1 2 3 / .5)    hsl(210 40% 10% / 50%)                             (spaces, `/` before alpha)
// Per function: RGB channels are all numbers or all percentages; HSL hue is a number or an angle, saturation and lightness
// are percentages; alpha is a number or a percentage. client/e2e/live-slide-color.spec.mjs checks every accepted shape
// against the real browser (CSS.supports), so this grammar cannot drift from what Chromium renders.
export const DEFAULT_BG = '#0e1a1f'

const NUM = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)`
const PCT = String.raw`${NUM}%`
const HUE = String.raw`${NUM}(?:deg|grad|rad|turn)?`
const ALPHA = String.raw`(?:${NUM}|${PCT})`
const COMMA = String.raw`\s*,\s*`
const SLASH = String.raw`\s*/\s*`
const SPACE = String.raw`\s+`
// three channels joined by `sep`; every channel of one kind (RGB: numbers or percentages, HSL: hue then two percentages)
const rgb = (sep: string) => String.raw`(?:${NUM}${sep}${NUM}${sep}${NUM}|${PCT}${sep}${PCT}${sep}${PCT})`
const hsl = (sep: string) => String.raw`${HUE}${sep}${PCT}${sep}${PCT}`
const fn = (names: string, body: (sep: string) => string) =>
  `(?:${names})\\(\\s*(?:${body(COMMA)}(?:${COMMA}${ALPHA})?|${body(SPACE)}(?:${SLASH}${ALPHA})?)\\s*\\)`
const COLOR_FN = new RegExp(`^(?:${fn('rgba?', rgb)}|${fn('hsla?', hsl)})$`, 'i')
const COLOR_HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const COLOR_VAR = /^var\(\s*--[a-z0-9_-]+\s*\)$/i
const COLOR_NAMES = new Set(
  (
    'transparent currentcolor aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan ' +
    'darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
    'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush ' +
    'lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen ' +
    'linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace ' +
    'olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen ' +
    'seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'
  ).split(' '),
)

export const safeColor = (c: unknown): string => {
  const v = typeof c === 'string' ? c.trim() : ''
  return v.length <= 64 && (COLOR_HEX.test(v) || COLOR_FN.test(v) || COLOR_VAR.test(v) || COLOR_NAMES.has(v.toLowerCase())) ? v : DEFAULT_BG
}
