import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Background, Controls, Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow } from '@xyflow/react'
import type { Connection, Edge, EdgeChangeset, Node, NodeChangeset, NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import './studio.css'
import * as Icon from '../Icons.tsx'
import { useT } from '../../lib/i18n.tsx'
import { connect, disconnect, edgeId, formatMs, layoutMissing, removeNode } from './studioLogic.ts'
import type { Graph, GraphNode, NodeCatalog, StepView } from './studioLogic.ts'

// The canvas: the graph drawn with @xyflow/react. The Graph stays the one source of truth (studioLogic.ts edits it); the flow nodes are derived from it
// on every render, so a node that is selected, moved, errored or running is just a different `data`. Colours come from the theme tokens (studio.css).

export const NODE_DRAG_MIME = 'application/x-agent-studio-node'

const CATEGORY_ICON: Record<string, (p: { size?: number }) => JSX.Element> = {
  trigger: Icon.Play,
  ai: Icon.Sparkle,
  logic: Icon.Layers,
  approval: Icon.Shield,
  output: Icon.FileText,
}
const TYPE_ICON: Record<string, (p: { size?: number }) => JSX.Element> = { agent: Icon.Bot, trigger_chat: Icon.Send, output_artifact: Icon.Download, if: Icon.Activity }

interface NodeData extends Record<string, unknown> {
  nodeType: string
  label: string
  summary: string
  category: string
  inputs: number
  outputs: string[]
  errors: string[]
  step: StepView | null
  stepText: string
  errorLabel: string
  handleLabels: Record<string, string>
}
type StudioFlowNode = Node<NodeData, 'studio'>

// each branch output sits at its share of the node's height: written as a custom property (--branch-top) that studio.css reads
const placeBranches = (root: HTMLElement | null) => {
  root?.querySelectorAll<HTMLElement>('[data-branch]').forEach((el) => el.style.setProperty('--branch-top', `${28 + Number(el.dataset.branch) * 34}%`))
}

function StudioNode({ id, data, selected }: NodeProps<StudioFlowNode>) {
  const Ico = TYPE_ICON[data.nodeType] ?? CATEGORY_ICON[data.category] ?? Icon.Sparkle
  const branching = data.outputs.length > 1
  return (
    <div ref={(el) => placeBranches(el)} className={`studio-node ${selected ? 'is-selected' : ''} ${data.errors.length ? 'has-error' : ''} ${data.step ? `step-${data.step.status}` : ''}`} data-node-id={id} data-node-type={data.nodeType} data-has-error={data.errors.length ? 'true' : undefined}>
      {data.inputs > 0 && <Handle type="target" position={Position.Left} />}
      <div className="studio-node-head">
        <span className="studio-node-icon" aria-hidden>
          <Ico size={14} />
        </span>
        <span className="min-w-0 break-words">{data.label}</span>
      </div>
      {data.summary && <div className="studio-node-sum">{data.summary}</div>}
      {data.errors.length > 0 && (
        <ul className="studio-node-errs list-disc" aria-label={data.errorLabel} data-node-errors>
          {data.errors.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      )}
      {data.step && (
        <div className="studio-node-step" data-step-status={data.step.status}>
          {data.stepText}
        </div>
      )}
      {data.outputs.map((h, i) =>
        branching ? (
          <span key={h}>
            <span className="studio-handle-label" data-branch={i}>
              {data.handleLabels[h] ?? h}
            </span>
            <Handle type="source" id={h} position={Position.Right} className="studio-branch-handle" data-branch={i} />
          </span>
        ) : (
          <Handle key={h} type="source" id={h} position={Position.Right} />
        )
      )}
    </div>
  )
}
const NODE_TYPES = { studio: StudioNode }

const summaryOf = (n: GraphNode): string => {
  const c = n.config as Record<string, unknown>
  const s = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 90) : '')
  if (n.type === 'if') return [s(c.left), s(c.op).replace(/_/g, ' '), s(c.right)].filter(Boolean).join(' ')
  return s(c.prompt) || s(c.template) || s(c.message) || s(c.title) || ''
}

interface CanvasProps {
  graph: Graph
  catalog: NodeCatalog
  selectedId: string | null
  /** node id → localized messages of its validation errors */
  nodeErrors: Map<string, string[]>
  steps: Map<string, StepView>
  onChange: (graph: Graph) => void
  onSelect: (id: string | null) => void
  onAdd: (type: string, at: { x: number; y: number }) => void
  onRefuse: () => void
  readOnly?: boolean
}

function Flow({ graph, catalog, selectedId, nodeErrors, steps, onChange, onSelect, onAdd, onRefuse, readOnly }: CanvasProps) {
  const t = useT()
  const { screenToFlowPosition, fitView } = useReactFlow()
  const [dims, setDims] = useState<Record<string, { width: number; height: number }>>({})
  const laid = useMemo(() => layoutMissing(graph), [graph])
  const graphRef = useRef(graph)
  // fit the graph once every node has its measured size (a fit before that frames boxes of the wrong size and clips the edges)
  const fitted = useRef(false)
  const measuredAll = laid.nodes.length > 0 && laid.nodes.every((n) => dims[n.id])
  useEffect(() => {
    if (fitted.current || !measuredAll) return
    fitted.current = true
    const id = requestAnimationFrame(() => void fitView({ padding: '6%', maxZoom: 1 }))
    return () => cancelAnimationFrame(id)
  }, [measuredAll, fitView])
  graphRef.current = laid

  const nodes = useMemo<StudioFlowNode[]>(
    () =>
      laid.nodes.map((n) => {
        const def = catalog.nodes[n.type]
        const step = steps.get(n.id) ?? null
        return {
          id: n.id,
          type: 'studio' as const,
          position: n.position ?? { x: 0, y: 0 },
          selected: n.id === selectedId,
          ...(dims[n.id] ? { measured: dims[n.id] } : {}),
          data: {
            nodeType: n.type,
            label: t(`agentStudio.node.${n.type}`),
            summary: summaryOf(n),
            category: def?.category ?? 'ai',
            inputs: def?.inputs ?? 1,
            outputs: def?.outputs ?? ['out'],
            errors: nodeErrors.get(n.id) ?? [],
            step,
            stepText: step ? `${t(`agentStudio.step.${step.status}`)}${step.ms !== undefined && step.status !== 'running' ? ` · ${formatMs(step.ms)}` : ''}` : '',
            errorLabel: t('agentStudio.node.errors'),
            handleLabels: { true: t('agentStudio.handle.true'), false: t('agentStudio.handle.false') },
          },
        }
      }),
    [laid, catalog, selectedId, nodeErrors, steps, dims, t]
  )
  const edges = useMemo<Edge[]>(
    () =>
      laid.edges.map((e) => ({
        id: e.id ?? edgeId(e),
        source: e.source,
        target: e.target,
        ...(e.sourceHandle ? { sourceHandle: e.sourceHandle, label: t(`agentStudio.handle.${e.sourceHandle}`) } : {}),
        type: 'smoothstep',
        markerEnd: { type: 'arrowclosed' as never },
        ariaLabel: t('agentStudio.edge.label', { from: e.source, to: e.target }),
        focusable: true,
      })),
    [laid, t]
  )

  const onNodesChange = useCallback(
    (changes: NodeChangeset<StudioFlowNode>) => {
      let g = graphRef.current
      let moved = false
      const measured: Record<string, { width: number; height: number }> = {}
      let select: string | null | undefined
      for (const c of changes) {
        if (c.type === 'dimensions' && c.dimensions) measured[c.id] = { width: c.dimensions.width, height: c.dimensions.height }
        else if (c.type === 'position' && c.position && !readOnly) {
          g = { ...g, nodes: g.nodes.map((n) => (n.id === c.id ? { ...n, position: { x: Math.round(c.position!.x), y: Math.round(c.position!.y) } } : n)) }
          moved = true
        } else if (c.type === 'remove' && !readOnly) {
          g = removeNode(g, c.id)
          moved = true
          if (c.id === selectedId) select = null
        } else if (c.type === 'select' && c.selected) select = c.id
      }
      if (Object.keys(measured).length) setDims((d) => ({ ...d, ...measured }))
      if (moved) onChange(g)
      if (select !== undefined) onSelect(select)
    },
    [onChange, onSelect, readOnly, selectedId]
  )
  const onEdgesChange = useCallback(
    (changes: EdgeChangeset<Edge>) => {
      if (readOnly) return
      let g = graphRef.current
      let changed = false
      for (const c of changes)
        if (c.type === 'remove') {
          g = disconnect(g, c.id)
          changed = true
        }
      if (changed) onChange(g)
    },
    [onChange, readOnly]
  )
  const onConnect = useCallback(
    (c: Connection) => {
      const next = connect(graphRef.current, { source: c.source, target: c.target, sourceHandle: c.sourceHandle }, catalog)
      if (next) onChange(next)
      else onRefuse()
    },
    [catalog, onChange, onRefuse]
  )
  const isValidConnection = useCallback((c: Connection | Edge) => !!connect(graphRef.current, { source: c.source, target: c.target, sourceHandle: c.sourceHandle }, catalog), [catalog])

  return (
    <div
      className="agent-flow h-full w-full"
      data-tour="studio-canvas"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(NODE_DRAG_MIME)) e.preventDefault()
      }}
      onDrop={(e) => {
        const type = e.dataTransfer.getData(NODE_DRAG_MIME)
        if (!type || readOnly) return
        e.preventDefault()
        onAdd(type, screenToFlowPosition({ x: e.clientX, y: e.clientY }))
      }}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        isValidConnection={isValidConnection}
        onNodeClick={(_, n) => onSelect(n.id)}
        onPaneClick={() => onSelect(null)}
        deleteKeyCode={readOnly ? null : ['Backspace', 'Delete']}
        nodesConnectable={!readOnly}
        nodesDraggable={!readOnly}
        fitView
        fitViewOptions={{ padding: '6%', maxZoom: 1 }}
        minZoom={0.3}
        ariaLabelConfig={{
          'node.a11yDescription.default': t('agentStudio.flow.nodeHint'),
          'node.a11yDescription.keyboardDisabled': t('agentStudio.flow.nodeHint'),
          'edge.a11yDescription.default': t('agentStudio.flow.edgeHint'),
          'controls.ariaLabel': t('agentStudio.flow.controls'),
          'controls.zoomIn.ariaLabel': t('agentStudio.flow.zoomIn'),
          'controls.zoomOut.ariaLabel': t('agentStudio.flow.zoomOut'),
          'controls.fitView.ariaLabel': t('agentStudio.flow.fit'),
          'controls.interactive.ariaLabel': t('agentStudio.flow.lock'),
          'handle.ariaLabel': t('agentStudio.flow.handle'),
        }}
      >
        <Background gap={20} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  )
}

export default function Canvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <Flow {...props} />
    </ReactFlowProvider>
  )
}
