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

## Charts (Apache ECharts)

- **`echarts`** 6.1.0 (https://github.com/apache/echarts). Licence: Apache-2.0. It is a runtime dependency, used unmodified: the chat charts and the slide charts are drawn with it, loaded on demand in per-family chunks. Its `NOTICE` ("Apache ECharts, Copyright 2017-2026 The Apache Software Foundation") ships in the package and is reproduced by reference here.
- **`zrender`** 6.1.0 (https://github.com/ecomfe/zrender), the rendering layer of ECharts. Licence: BSD-3-Clause. Runtime dependency, unmodified.

## Interface fonts (IBM Plex, `@fontsource`)

- **`@fontsource/ibm-plex-sans`**, **`@fontsource/ibm-plex-serif`** and **`@fontsource/ibm-plex-mono`** 5.3.0 (https://github.com/fontsource/font-files). Licence: SIL Open Font License 1.1, Copyright IBM Corp. The Latin woff and woff2 files are bundled into the client build so the interface loads no font from another host. Each package ships its own `LICENSE` with the licence text and the copyright line.

## Slide renderer (Chromium)

- **`@sparticuz/chromium`** 138.0.2 (https://github.com/Sparticuz/chromium). Licence of the package: MIT. It ships a Chromium build for serverless platforms, used unmodified by the slide render host (`server/slideRender/`) only when `DECK_VISUAL_REVIEW` is `check` or `full`. Chromium itself is made of the Chromium Authors' code (BSD-style licence) and many third-party components under their own licences; the browser lists them in full at `chrome://credits`.
- **`playwright-core`** 1.65.0 (https://github.com/microsoft/playwright). Licence: Apache-2.0. Runtime dependency, used unmodified to drive that browser. `@playwright/test` 1.65.0 (Apache-2.0, development only) runs the end-to-end suite.

## Accessibility tests (`@axe-core/playwright`)

- **`@axe-core/playwright`** 4.14.0 (https://github.com/dequelabs/axe-core-npm). Licence: MPL-2.0. Development dependency, used unmodified by the end-to-end accessibility specs; it ships nothing in the application build. It runs `axe-core` (see the section above).
