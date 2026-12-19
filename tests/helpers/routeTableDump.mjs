// Serialises the mounted Express stack of the app in ORDER (not sorted): every layer, route or
// middleware, with its method/path/handler chain, so a reordering of the `routes` list in
// server/index.ts shows up as a diff. Handler identities are names only, never source or values.
const name = (fn) => fn?.name || '<anonymous>'

export function dumpRouteTable(app) {
  const lines = []
  // the static frontend (express.static + the SPA `GET *`) is mounted only when client/dist exists; the
  // table must not depend on whether the client was built before the test ran
  const layers = app._router.stack.filter((l) => !(l.route ? l.route.path === '*' : l.handle?.name === 'serveStatic'))
  layers.forEach((layer, i) => {
    if (layer.route) {
      const chain = layer.route.stack.map((l) => name(l.handle)).join(',')
      const methods = Object.keys(layer.route.methods).map((m) => m.toUpperCase()).join('|')
      lines.push(`${i} ROUTE ${methods} ${String(layer.route.path)} [${chain}]`)
    } else {
      lines.push(`${i} USE ${name(layer.handle)} ${layer.regexp?.source ?? ''}`)
    }
  })
  return lines.join('\n') + '\n'
}
