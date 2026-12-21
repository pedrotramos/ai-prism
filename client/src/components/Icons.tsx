import type { SVGProps } from 'react'
import genieOneIconUrl from '../assets/tool-icons/genie-one.png'
import genieSpacesIconUrl from '../assets/tool-icons/genie-spaces.png'
import ucFunctionsIconUrl from '../assets/tool-icons/uc-functions.png'
import vectorSearchIconUrl from '../assets/tool-icons/vector-search.png'
import mcpExternalIconUrl from '../assets/tool-icons/mcp-external.png'

interface IconProps {
  size?: number
  className?: string
  sw?: number
}

const img = (src: string, alt: string) => (p: IconProps) => (
  <img
    src={src}
    alt={alt}
    width={p.size || 18}
    height={p.size || 18}
    decoding="async"
    className={p.className}
    /* data */ style={{ objectFit: 'contain', flexShrink: 0 }}
  />
)

// Illustration-style tool icons (not stroke paths like the rest of this
// file) supplied for each tool category — rendered as images rather than
// redrawn as SVG paths, to keep them pixel-faithful to the originals.
export const GenieOne = img(genieOneIconUrl, 'Genie One')
export const GenieSpaces = img(genieSpacesIconUrl, 'Genie Agents')
export const UcFunctions = img(ucFunctionsIconUrl, 'Unity Catalog Functions')
export const VectorSearch = img(vectorSearchIconUrl, 'Vector Search Indexes')
export const McpExternal = img(mcpExternalIconUrl, 'MCPs Externos')

const s = (props: IconProps): SVGProps<SVGSVGElement> => ({
  width: props.size || 18,
  height: props.size || 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: props.sw || 1.8,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  className: props.className,
})

export const Plus = (p: IconProps) => (
  <svg {...s(p)}><path d="M12 5v14M5 12h14" /></svg>
)
export const Lock = (p: IconProps) => (
  <svg {...s(p)}><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
)
export const Trash = (p: IconProps) => (
  <svg {...s(p)}><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m2 0v14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V6" /></svg>
)
export const Paperclip = (p: IconProps) => (
  <svg {...s(p)}><path d="M21.4 11.05 12.25 20.2a5 5 0 0 1-7.07-7.07l9.19-9.19a3 3 0 0 1 4.24 4.24l-9.2 9.19a1 1 0 0 1-1.41-1.41l8.48-8.49" /></svg>
)
export const Mic = (p: IconProps) => (
  <svg {...s(p)}><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10a7 7 0 0 0 14 0M12 19v3" /></svg>
)
export const Send = (p: IconProps) => (
  <svg {...s(p)}><path d="M12 19V5M5 12l7-7 7 7" /></svg>
)
export const Stop = (p: IconProps) => (
  <svg {...s(p)}><rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" stroke="none" /></svg>
)
export const Waveform = (p: IconProps) => (
  <svg {...s(p)}><path d="M3 12h2M8 7v10M12 4v16M16 8v8M20 11h1" /></svg>
)
export const Settings = (p: IconProps) => (
  <svg {...s(p)}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>
)
export const Sun = (p: IconProps) => (
  <svg {...s(p)}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4" /></svg>
)
export const Moon = (p: IconProps) => (
  <svg {...s(p)}><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" /></svg>
)
export const Copy = (p: IconProps) => (
  <svg {...s(p)}><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
)
export const Check = (p: IconProps) => (
  <svg {...s(p)}><path d="M20 6 9 17l-5-5" /></svg>
)
export const Close = (p: IconProps) => (
  <svg {...s(p)}><path d="M18 6 6 18M6 6l12 12" /></svg>
)
export const Menu = (p: IconProps) => (
  <svg {...s(p)}><path d="M3 6h18M3 12h18M3 18h18" /></svg>
)
export const Pencil = (p: IconProps) => (
  <svg {...s(p)}><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
)
export const Speaker = (p: IconProps) => (
  <svg {...s(p)}><path d="M11 5 6 9H2v6h4l5 4zM15.5 8.5a5 5 0 0 1 0 7M19 5a9 9 0 0 1 0 14" /></svg>
)
export const Regenerate = (p: IconProps) => (
  <svg {...s(p)}><path d="M21 2v6h-6M3 12a9 9 0 0 1 15-6.7L21 8M3 22v-6h6M21 12a9 9 0 0 1-15 6.7L3 16" /></svg>
)
// Curved-arrow undo/redo (Claude Design edit toolbar): a hook that curves back
// on itself with the arrowhead at the tail — mirror for redo.
export const Undo = (p: IconProps) => (
  <svg {...s(p)}><path d="M9 14 4 9l5-5" /><path d="M4 9h11a5 5 0 0 1 0 10h-1" /></svg>
)
export const Redo = (p: IconProps) => (
  <svg {...s(p)}><path d="m15 14 5-5-5-5" /><path d="M20 9H9a5 5 0 0 0 0 10h1" /></svg>
)
export const File = (p: IconProps) => (
  <svg {...s(p)}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></svg>
)
export const Sparkle = (p: IconProps) => (
  <svg {...s(p)} data-icon="sparkle"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" /></svg>
)
// two hemispheres with folds — Smart Routing (Auto) in the model picker and the "Auto → model" chip
export const Brain = (p: IconProps) => (
  <svg {...s(p)} data-icon="brain">
    <path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
    <path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
    <path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4" />
    <path d="M17.599 6.5a3 3 0 0 0 .399-1.375M6.003 5.125A3 3 0 0 0 6.401 6.5M3.477 10.896a4 4 0 0 1 .585-.396M19.938 10.5a4 4 0 0 1 .585.396M6 18a4 4 0 0 1-1.967-.516M19.967 17.484A4 4 0 0 1 18 18" />
  </svg>
)
// picture frame + sun + mountain — the generic "image" glyph
export const Image = (p: IconProps) => (
  <svg {...s(p)}><rect x="3" y="3" width="18" height="18" rx="2.5" /><circle cx="8.5" cy="8.5" r="1.6" /><path d="m21 15-4.5-4.5L6 21" /></svg>
)
export const ChevronDown = (p: IconProps) => (
  <svg {...s(p)}><path d="m6 9 6 6 6-6" /></svg>
)
export const Search = (p: IconProps) => (
  <svg {...s(p)}><circle cx="11" cy="11" r="7.5" /><path d="m20.5 20.5-4-4" /></svg>
)
export const Edit = (p: IconProps) => (
  <svg {...s(p)}><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" /><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4z" /></svg>
)
export const Wrench = (p: IconProps) => (
  <svg {...s(p)}><path d="M14.7 6.3a4 4 0 0 1-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 1 5.4-5.4l-2.3 2.3-2-2z" /></svg>
)
// the generic tools glyph of the composer trigger: the wrench in the surrounding text colour (it was a red PNG)
export const ToolsGlyph = (p: IconProps) => (
  <svg {...s(p)} data-tools-glyph>
    <path d="M14.7 6.3a4 4 0 0 1-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 1 5.4-5.4l-2.3 2.3-2-2z" />
  </svg>
)
// monochrome toolbox (stroke) — for the admin Tools tab, matching the other
// rail icons (ToolsGlyph is the same wrench for the chat tools trigger)
export const Toolbox = (p: IconProps) => (
  <svg {...s(p)}><path d="M4 8h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" /><path d="M8 8V6a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18M10 12h4" /></svg>
)
export const Terminal = (p: IconProps) => (
  <svg {...s(p)}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M13 15h4" /></svg>
)
export const ChevronRight = (p: IconProps) => (
  <svg {...s(p)}><path d="m9 6 6 6-6 6" /></svg>
)
export const PanelLeft = (p: IconProps) => (
  <svg {...s(p)}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
)
export const ChevronLeft = (p: IconProps) => (
  <svg {...s(p)}><path d="m15 6-6 6 6 6" /></svg>
)
export const AlertTriangle = (p: IconProps) => (
  <svg {...s(p)}><path d="M10.3 3.9 1.8 18a1 1 0 0 0 .87 1.5h18.6a1 1 0 0 0 .87-1.5L13.7 3.9a1 1 0 0 0-1.74 0z" /><path d="M12 9v4M12 17h.01" /></svg>
)
export const Database = (p: IconProps) => (
  <svg {...s(p)}><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" /></svg>
)
// a document with a folded corner and a table/grid inside — the spreadsheet
// file card icon (replaces the misleading Database cylinder). The page body
// spans x:4→18 (center 11); the grid is centered exactly on that (x:6→16,
// width 10) with roomy cells (3 cols × 3 rows) so it reads clearly small.
export const SpreadsheetFile = (p: IconProps) => (
  <svg {...s(p)}>
    <path d="M6 2h8l4 4v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z" />
    <path d="M14 2v4h4" />
    <rect x="6" y="10" width="10" height="9" rx="0.6" />
    <path d="M6 13h10M6 16h10M9.33 10v9M12.67 10v9" />
  </svg>
)
export const Plug = (p: IconProps) => (
  <svg {...s(p)}><path d="M12 22v-5M9 8V2M15 8V2M18 8v5a6 6 0 0 1-12 0V8z" /></svg>
)
export const Download = (p: IconProps) => (
  <svg {...s(p)}><path d="M12 3v12m0 0 5-5m-5 5-5-5M4 20h16" /></svg>
)
export const Upload = (p: IconProps) => (
  <svg {...s(p)}><path d="M12 21V9m0 0-5 5m5-5 5 5M4 4h16" /></svg>
)
export const FileText = (p: IconProps) => (
  <svg {...s(p)}><path d="M6 2h9l5 5v15a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z" /><path d="M14 2v6h6M8 13h8M8 17h8M8 9h3" /></svg>
)
export const History = (p: IconProps) => (
  <svg {...s(p)}><path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5" /><path d="M12 7v5l3.5 2" /></svg>
)
export const Clock = (p: IconProps) => (
  <svg {...s(p)}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
)
export const Presentation = (p: IconProps) => (
  <svg {...s(p)}><rect x="2" y="3" width="20" height="13" rx="1.5" /><path d="M8 21h8M12 16v5M6 8h4M6 11h7" /></svg>
)
// slideshow: a screen with a play mark on a stand (the PowerPoint "Slide Show" glyph)
export const Slideshow = (p: IconProps) => (
  <svg {...s(p)} data-icon="present"><rect x="2" y="3" width="20" height="14" rx="1.5" /><path d="M10 7.5v5l4.5-2.5zM8 21h8M12 17v4" /></svg>
)
// rich-text editor toolbar glyphs (lucide-standard paths)
export const List = (p: IconProps) => (
  <svg {...s(p)}><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></svg>
)
export const ListOrdered = (p: IconProps) => (
  <svg {...s(p)}><path d="M10 6h11M10 12h11M10 18h11M4 6h1v4M4 10h2M6 18H4c0-1 2-2 2-3s-1-1.5-2-1" /></svg>
)
export const Quote = (p: IconProps) => (
  <svg {...s(p)}><path d="M6 17h3l2-4V7H5v6h3zM14 17h3l2-4V7h-6v6h3z" /></svg>
)
export const Link = (p: IconProps) => (
  <svg {...s(p)}><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></svg>
)
export const Eraser = (p: IconProps) => (
  <svg {...s(p)}><path d="M7 21h10M5 13l6-6 7 7-5 5H8z" /></svg>
)
export const Eye = (p: IconProps) => (
  <svg {...s(p)}><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z" /><circle cx="12" cy="12" r="3" /></svg>
)
export const Info = (p: IconProps) => (
  <svg {...s(p)}><circle cx="12" cy="12" r="10" /><path d="M12 16v-5M12 8h.01" /></svg>
)
export const Layers = (p: IconProps) => (
  <svg {...s(p)}><path d="m12 2 9 5-9 5-9-5 9-5Z" /><path d="m3 12 9 5 9-5" /><path d="m3 17 9 5 9-5" /></svg>
)
export const Folder = (p: IconProps) => (
  <svg {...s(p)}><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></svg>
)
export const Play = (p: IconProps) => (
  <svg {...s(p)}><path d="M7 4.5v15l12-7.5z" /></svg>
)
export const User = (p: IconProps) => (
  <svg {...s(p)}><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
)
export const Users = (p: IconProps) => (
  <svg {...s(p)}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8" /></svg>
)
export const Shield = (p: IconProps) => (
  <svg {...s(p)}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>
)
export const Star = (p: IconProps) => (
  <svg {...s(p)}><path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z" /></svg>
)
export const Pin = (p: IconProps & { filled?: boolean }) => (
  <svg {...s(p)} fill={p.filled ? 'currentColor' : 'none'}><path d="M12 17v5M9 3h6l-1 6 3 3v2H7v-2l3-3z" /></svg>
)
export const Globe2 = (p: IconProps) => (
  <svg {...s(p)}><circle cx="12" cy="12" r="10" /><path d="M2 12h20M12 2a15 15 0 0 1 4 10 15 15 0 0 1-4 10 15 15 0 0 1-4-10 15 15 0 0 1 4-10z" /></svg>
)
export const Expand = (p: IconProps) => (
  <svg {...s(p)}><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></svg>
)
export const Shrink = (p: IconProps) => (
  <svg {...s(p)}><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" /></svg>
)
export const Wand = (p: IconProps) => (
  <svg {...s(p)}><path d="m15 4 5 5L8.5 20.5a2.1 2.1 0 0 1-3-3L17 6" /><path d="M15 4l5 5M9 3l.8 2.2L12 6l-2.2.8L9 9l-.8-2.2L6 6l2.2-.8zM19 13l.6 1.6L21 15l-1.4.6L19 17l-.6-1.4L17 15l1.4-.4z" /></svg>
)
// A faceted prism/gem — the mark for an activated skill (nods to "AI Prism").
// Elegant line form: a hexagonal cut gem with internal facet lines that catch
// the eye without shouting.
export const SkillGlyph = (p: IconProps) => (
  <svg {...s(p)}>
    <path d="M12 2.5 20 8v8l-8 5.5L4 16V8z" />
    <path d="M12 2.5v19M4 8l8 4 8-4M12 12l-4.5 9.5M12 12l4.5 9.5" />
  </svg>
)
export const Monitor = (p: IconProps) => (
  <svg {...s(p)}><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
)
export const Bell = (p: IconProps) => (
  <svg {...s(p)}><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0" /></svg>
)
export const Languages = (p: IconProps) => (
  <svg {...s(p)}><path d="M4 5h7M9 3v2c0 4.4-2.7 8-6 8M5 9c0 2.5 3 4.5 6 4.5M12 20l4-9 4 9M14.5 16h5" /></svg>
)
// taxímetro: a speedometer gauge with its needle
export const Gauge = (p: IconProps) => (
  <svg {...s(p)}><path d="M3.5 17a9 9 0 1 1 17 0" /><path d="M12 13.5 16 9" /><circle cx="12" cy="14" r="1.2" /></svg>
)
// the Agents and Costs nav glyphs of the design mockup
export const Bot = (p: IconProps) => (
  <svg {...s(p)}><rect x="3" y="8" width="18" height="12" rx="3" /><path d="M12 8V4M9 4h6" /><circle cx="9" cy="14" r="1.2" /><circle cx="15" cy="14" r="1.2" /></svg>
)
export const Coins = (p: IconProps) => (
  <svg {...s(p)}><circle cx="8" cy="8" r="6" /><path d="M18.1 10.4A6 6 0 1 1 10.3 18M7 6h1v4" /></svg>
)
export const Palette = (p: IconProps) => (
  <svg {...s(p)}>
    <path d="M12 2a10 10 0 0 0 0 20 2 2 0 0 0 2-2v-1a1.5 1.5 0 0 1 1.5-1.5H18a4 4 0 0 0 4-4A10 10 0 0 0 12 2z" />
    <circle cx="7.5" cy="10.5" r="1" fill="currentColor" />
    <circle cx="10.5" cy="7" r="1" fill="currentColor" />
    <circle cx="15" cy="7.5" r="1" fill="currentColor" />
    <circle cx="17.5" cy="11.5" r="1" fill="currentColor" />
  </svg>
)
// a pulse line (the Observability entry)
export const Activity = (p: IconProps) => (
  <svg {...s(p)}><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></svg>
)
