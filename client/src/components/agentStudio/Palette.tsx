import { useT } from '../../lib/i18n.tsx'
import { NODE_DRAG_MIME } from './Canvas.tsx'
import type { Graph, NodeCatalog } from './studioLogic.ts'

// The node palette: every node type of the catalog, grouped by category. Each one is a button (Tab to reach, Enter or Space to add), and can also be
// dragged onto the canvas. A second trigger is refused (a graph has one), and a node the org policy turned off says why.

interface Props {
  catalog: NodeCatalog
  graph: Graph
  onAdd: (type: string) => void
  readOnly?: boolean
}

export default function Palette({ catalog, graph, onAdd, readOnly }: Props) {
  const t = useT()
  const hasTrigger = graph.nodes.some((n) => catalog.nodes[n.type]?.category === 'trigger')
  return (
    <nav aria-label={t('agentStudio.palette.title')} data-tour="studio-palette" className="min-h-0 overflow-y-auto p-3 space-y-4">
      <h2 className="text-label font-semibold text-[var(--text)]">{t('agentStudio.palette.title')}</h2>
      <p className="text-label text-[var(--muted)]">{t('agentStudio.palette.hint')}</p>
      {catalog.categories.map((cat) => {
        const types = Object.entries(catalog.nodes).filter(([, n]) => n.category === cat)
        if (!types.length) return null
        return (
          <section key={cat} aria-labelledby={`pal-${cat}`}>
            <h3 id={`pal-${cat}`} className="mb-1.5 text-label font-semibold uppercase tracking-wide text-[var(--muted)]">
              {t(`agentStudio.category.${cat}`)}
            </h3>
            <ul className="space-y-1.5">
              {types.map(([type, def]) => {
                const blocked = readOnly || (def.category === 'trigger' && hasTrigger) || !!def.disabled
                const why = def.disabled ? t('agentStudio.palette.policyOff') : def.category === 'trigger' && hasTrigger ? t('agentStudio.palette.oneTrigger') : ''
                return (
                  <li key={type}>
                    <button
                      type="button"
                      data-palette-type={type}
                      disabled={blocked}
                      draggable={!blocked}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(NODE_DRAG_MIME, type)
                        e.dataTransfer.effectAllowed = 'copy'
                      }}
                      onClick={() => onAdd(type)}
                      aria-label={t('agentStudio.palette.add', { name: t(`agentStudio.node.${type}`) })}
                      aria-describedby={`pal-d-${type}`}
                      className="w-full text-left rounded-control border border-[var(--border)] bg-raised px-3 py-2 min-h-11 hover:bg-[var(--surface-3)] disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    >
                      <span className="block text-label font-semibold text-[var(--text)]">{t(`agentStudio.node.${type}`)}</span>
                      <span id={`pal-d-${type}`} className="block text-label text-[var(--muted)]">
                        {why || t(`agentStudio.nodeHint.${type}`)}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
    </nav>
  )
}
