import * as Icon from '../Icons.tsx'
import Markdown from './Markdown.tsx'
import { parseToolResult } from './genieResult.ts'
import type { ResultNode } from './genieResult.ts'

function Nodes({ nodes }: { nodes: ResultNode[] }) {
  return (
    <>
      {nodes.map((n, i) =>
        n.type === 'md' ? (
          <Markdown key={i} text={n.text} />
        ) : (
          // a real <details>: native keyboard and screen-reader disclosure
          <details key={i} className="result-details">
            <summary>
              <Icon.ChevronRight size={12} className="result-details-chevron shrink-0" aria-hidden />
              <span className="min-w-0 break-words">{n.summary}</span>
            </summary>
            <div className="result-details-body">
              <Nodes nodes={n.children} />
            </div>
          </details>
        )
      )}
    </>
  )
}

/** A markdown tool result with its <details>/<summary> shown as collapsibles (never raw HTML). */
export default function ToolResultView({ text }: { text: string }) {
  return <Nodes nodes={parseToolResult(text)} />
}
