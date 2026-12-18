// The slice of d3-geo the runtime uses (shared/geo/layout.ts): project a [lng, lat] onto the stored 1000-px box. d3-geo ships no types and
// the build script (scripts/geo/build-geo.mjs) is plain JS, so the three calls the layout needs are declared here.
declare module 'd3-geo' {
  export interface GeoProjection {
    (point: [number, number]): [number, number] | null
    scale(k: number): GeoProjection
    translate(t: [number, number]): GeoProjection
    rotate(r: [number, number]): GeoProjection
    parallels(p: [number, number]): GeoProjection
  }
  export function geoEqualEarth(): GeoProjection
  export function geoConicEqualArea(): GeoProjection
}
