// Public surface of the pins domain: the route registrar (server/index.ts keeps the route order) and the store contract.
export { default as registerPinRoutes } from './routes/pins.ts'
export type { PinStore, PutResult } from './pinsStore.ts'
