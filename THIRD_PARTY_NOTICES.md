# Third-party notices

## Provider marks (lobe-icons)

The model provider marks in `client/src/lib/providerMarks.ts` (Claude, OpenAI, Gemini, DeepSeek, Zhipu, Kimi, Qwen, Meta and MCP) reuse SVG path data from **lobe-icons**.

- Package: `@lobehub/icons-static-svg` **1.102.0**, the plain mono variants (`icons/<name>.svg`).
- Source: https://github.com/lobehub/lobe-icons
- Licence: MIT, as declared in the package manifest (author: LobeHub). The npm tarball ships no separate LICENSE file; the text below is the standard MIT text with the manifest author as holder.

Only the path strings are vendored (no package dependency). The marks are drawn in `currentColor`.

```
MIT License

Copyright (c) LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The marks themselves remain trademarks of their owners (Anthropic, OpenAI, Google, DeepSeek, Zhipu AI, Moonshot AI, Alibaba, Meta, and the Model Context Protocol project). They identify models and imply no affiliation or endorsement.

## Map geometry (Natural Earth, IBGE)

The map layers in `shared/geo/data` come from **Natural Earth** (1:110m Admin 0 countries, public domain) and **IBGE** (state and municipality meshes, CC BY 4.0, "Fonte: IBGE"). The licence text, the sources and the attribution lines are in `shared/geo/data/NOTICE`. Build tools: `mapshaper` (MPL-2.0, development only) and `d3-geo` (ISC, also used at runtime to project points).


## Chart rasterizer and font (CH8)

- **`@resvg/resvg-wasm`** 2.6.2 (https://github.com/thx/resvg-js, built on https://github.com/RazrFalcon/resvg). Licence: MPL-2.0. It is used unmodified, as a dependency, to draw a chart's SVG to a PNG on the server for the `.xlsx` export (`server/chartRaster.ts`). The build copies its `.wasm` to `server-dist/resvg_bg.wasm`.
- **IBM Plex Sans** Regular and Bold, Latin subset (`shared/chart/fonts/`). Licence: SIL Open Font License 1.1; the notice and licence text are in `shared/chart/fonts/NOTICE`. The files are the tables of `@fontsource/ibm-plex-sans`'s woff files, unwrapped to TrueType.

## Slide checker (axe-core)

- **`axe-core`** 4.14.0 (https://github.com/dequelabs/axe-core). Licence: MPL-2.0. It is a runtime dependency, used unmodified: `shared/slideLint/runner.ts` evaluates its `axe.source` in a rendered slide to run the `color-contrast` rule. The MPL file-level copyleft covers axe-core's own files only; no file of ours is derived from them. Source: the package on npm and the repository above.
