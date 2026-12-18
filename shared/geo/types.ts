// Shapes of the committed map geometry (shared/geo/data/*.json), written by scripts/geo/build-geo.mjs and
// served by GET /api/geo/:file. Design: design-charts §5.2. Paths are absolute M/L/Z only, at 0.1 px, on a
// box 1000 px wide; `projection` is what the runtime needs to project a coordinate onto the same box
// (d3-geo, points only).

export type GeoLayer = 'world' | 'br-uf' | 'br-mun'

export interface GeoLayerFile {
  v: 1
  layer: GeoLayer
  /** 'BR-SP' for one UF's municipalities; absent = the whole layer */
  scope?: string
  /** 1000 × h */
  viewBox: [number, number]
  projection: {
    type: 'equalEarth' | 'conicEqualArea'
    scale: number
    translate: [number, number]
    rotate?: [number, number]
    parallels?: [number, number]
  }
  /** key, name, path, label anchor (inside the largest piece) */
  features: Array<{ k: string; n: string; d: string; c: [number, number] }>
}

/** One line of manifest.json. `name` is `<layer>[-<UF>].<first 10 hex of sha256>.json`; `keys.*` files hold the key index. */
export interface GeoManifestFile {
  name: string
  layer: GeoLayer
  scope?: string
  bytes: number
  sha256: string
  features: number
}

export interface GeoManifest {
  v: 1
  sources: { naturalEarth: string; ibge: string; inputs: Array<{ name: string; sha256: string }> }
  /** sorted by name */
  files: GeoManifestFile[]
}

/** keys.world: ISO codes and the names in the three UI languages (`f` = accent- and case-folded). */
export interface WorldKey {
  k: string
  a2: string | null
  n: { pt: string; en: string; es: string }
  f: string[]
}
/** keys.br-uf */
export interface UfKey {
  k: string
  code: number
  uf: string
  n: string
  f: string
}
/** keys.br-mun: `k` is the 7-digit IBGE code */
export interface MunKey {
  k: string
  name: string
  uf: string
  f: string
}
