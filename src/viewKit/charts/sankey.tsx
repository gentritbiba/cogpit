/**
 * Sankey diagrams: flows between named nodes, each node in the column of its
 * longest path from a source. A flow that would close a loop is dropped.
 */
import { useState, type CSSProperties, type PointerEvent } from "react"
import { formatValue } from "../ui"
import { chartColor, numberOf, type Datum } from "./data"
import { useWidth } from "./useWidth"

export interface SankeyChartProps {
  /** One row per flow. */
  data: readonly Datum[]
  /** The key naming where a flow starts. */
  from?: string
  /** The key naming where a flow ends. */
  to?: string
  /** The key holding a flow's size. */
  value?: string
  height?: number
  /** Node colors in order of first appearance, or by node name. */
  colors?: readonly string[] | Readonly<Record<string, string>>
  format?: (value: number) => string
  title?: string
  className?: string
  style?: CSSProperties
}

export interface SankeyNode {
  name: string
  index: number
  depth: number
  value: number
  color: string
  x: number
  y: number
  height: number
  labelLeft: boolean
}

export interface SankeyLink {
  index: number
  source: SankeyNode
  target: SankeyNode
  value: number
  width: number
  sourceY: number
  targetY: number
}

interface Keys {
  from: string
  to: string
  value: string
}

interface LayoutOptions {
  width: number
  height: number
  colors?: SankeyChartProps["colors"]
  format: (value: number) => string
}

type Hover = { kind: "node" | "link"; index: number; x: number; y: number }

export const NODE_WIDTH = 12
const GAP = 12
const PAD = 6
/** Room for a node's two label lines, so small nodes never stack their labels. */
const LABEL_BOX = 32
const MIN_NODE = 2

interface Flow {
  index: number
  from: number
  to: number
  value: number
}

function readFlows(rows: readonly Datum[], keys: Keys) {
  const names: string[] = []
  const ids = new Map<string, number>()
  const id = (name: string) => {
    let index = ids.get(name)
    if (index === undefined) {
      index = names.length
      ids.set(name, index)
      names.push(name)
    }
    return index
  }
  const flows: Flow[] = []
  const byPair = new Map<string, Flow>()
  const next: number[][] = []
  const reaches = (start: number, goal: number) => {
    const seen = new Set<number>()
    const stack = [start]
    while (stack.length) {
      const at = stack.pop()!
      if (at === goal) return true
      if (seen.has(at)) continue
      seen.add(at)
      stack.push(...(next[at] ?? []))
    }
    return false
  }
  for (const row of rows) {
    const size = numberOf(row[keys.value])
    const start = row[keys.from]
    const end = row[keys.to]
    if (size === null || size <= 0 || start == null || end == null || String(start) === String(end)) continue
    const from = id(String(start))
    const to = id(String(end))
    const pair = byPair.get(`${from}>${to}`)
    if (pair) {
      pair.value += size
      continue
    }
    if (reaches(to, from)) continue
    const flow = { index: flows.length, from, to, value: size }
    flows.push(flow)
    byPair.set(`${from}>${to}`, flow)
    ;(next[from] ??= []).push(to)
  }
  return { names, flows }
}

function colorOf(name: string, index: number, colors: SankeyChartProps["colors"]): string {
  if (colors && !Array.isArray(colors)) return (colors as Readonly<Record<string, string>>)[name] ?? chartColor(index)
  return chartColor(index, colors as readonly string[] | undefined)
}

/**
 * Node and link positions in pixels for a chart of the given width, and the
 * height it needs: at least the one asked for, more when a column holds more
 * labeled nodes than fit.
 */
export function layoutSankey(rows: readonly Datum[], keys: Keys, options: LayoutOptions): { nodes: SankeyNode[]; links: SankeyLink[]; height: number } {
  const { names, flows } = readFlows(rows, keys)
  if (flows.length === 0) return { nodes: [], links: [], height: options.height }
  const { width, format } = options

  const depth = names.map(() => 0)
  for (let pass = 0; pass < names.length; pass++) {
    let changed = false
    for (const flow of flows) {
      if (depth[flow.to]! <= depth[flow.from]!) {
        depth[flow.to] = depth[flow.from]! + 1
        changed = true
      }
    }
    if (!changed) break
  }
  const inflow = names.map(() => 0)
  const outflow = names.map(() => 0)
  for (const flow of flows) {
    outflow[flow.from]! += flow.value
    inflow[flow.to]! += flow.value
  }
  const value = names.map((_, index) => Math.max(inflow[index]!, outflow[index]!))
  const lastDepth = Math.max(...depth)
  const columns = Array.from({ length: lastDepth + 1 }, (_, column) => names.map((_, index) => index).filter((index) => depth[index] === column))

  const labelWidth = (index: number) => Math.max(names[index]!.length * 7, format(value[index]!).length * 6.5) + 8
  const left = Math.min(width * 0.3, Math.max(...columns[0]!.map(labelWidth)))
  const right = Math.min(width * 0.3, Math.max(...columns[lastDepth]!.map(labelWidth)))
  const span = Math.max(0, width - left - right - NODE_WIDTH)
  const xOf = (column: number) => left + (column * span) / lastDepth

  const height = Math.max(options.height, Math.max(...columns.map((column) => column.length * (LABEL_BOX + GAP) - GAP)) + PAD * 2)
  const room = height - PAD * 2
  let scale = Math.min(...columns.map((column) => (room - GAP * (column.length - 1)) / column.reduce((sum, index) => sum + value[index]!, 0)))
  for (let pass = 0; pass < 8; pass++) {
    const before = scale
    for (const column of columns) {
      const small = column.filter((index) => value[index]! * scale < LABEL_BOX)
      const large = column.reduce((sum, index) => sum + (small.includes(index) ? 0 : value[index]!), 0)
      if (large > 0) scale = Math.min(scale, Math.max(0, room - GAP * (column.length - 1) - LABEL_BOX * small.length) / large)
    }
    if (scale === before) break
  }

  const nodes: SankeyNode[] = names.map((name, index) => ({
    name,
    index,
    depth: depth[index]!,
    value: value[index]!,
    color: colorOf(name, index, options.colors),
    x: xOf(depth[index]!),
    y: 0,
    height: Math.max(MIN_NODE, value[index]! * scale),
    labelLeft: depth[index] === 0,
  }))
  const box = (node: SankeyNode) => Math.max(node.height, LABEL_BOX)

  // Each flow's slot along its source while columns are placed, in data order.
  const slot = new Map<Flow, number>()
  const used = names.map(() => 0)
  for (const flow of flows) {
    slot.set(flow, used[flow.from]!)
    used[flow.from]! += flow.value * scale
  }

  columns.forEach((column, at) => {
    const ideal = new Map<number, number>()
    if (at === 0) {
      const total = column.reduce((sum, index) => sum + box(nodes[index]!), 0) + GAP * (column.length - 1)
      let top = PAD + Math.max(0, (room - total) / 2)
      for (const index of column) {
        ideal.set(index, top + box(nodes[index]!) / 2)
        top += box(nodes[index]!) + GAP
      }
    } else {
      for (const index of column) {
        const incoming = flows.filter((flow) => flow.to === index)
        const weight = incoming.reduce((sum, flow) => sum + flow.value, 0)
        const center = incoming.reduce((sum, flow) => sum + (nodes[flow.from]!.y + slot.get(flow)! + (flow.value * scale) / 2) * flow.value, 0)
        ideal.set(index, center / weight)
      }
    }
    const order = [...column].sort((a, b) => ideal.get(a)! - ideal.get(b)!)
    const tops = order.map((index) => ideal.get(index)! - box(nodes[index]!) / 2)
    let floor = PAD
    order.forEach((index, n) => {
      tops[n] = Math.max(tops[n]!, floor)
      floor = tops[n]! + box(nodes[index]!) + GAP
    })
    let ceiling = height - PAD
    for (let n = order.length - 1; n >= 0; n--) {
      const size = box(nodes[order[n]!]!)
      tops[n] = Math.min(tops[n]!, ceiling - size)
      ceiling = tops[n]! - GAP
    }
    floor = PAD
    order.forEach((index, n) => {
      const node = nodes[index]!
      tops[n] = Math.max(tops[n]!, floor)
      floor = tops[n]! + box(node) + GAP
      node.y = tops[n]! + (box(node) - node.height) / 2
    })
  })

  // Final slots: each node's flows in the order of the nodes at their other end, so bands cross as little as possible.
  const center = (node: SankeyNode) => node.y + node.height / 2
  const sourceY = new Map<Flow, number>()
  const targetY = new Map<Flow, number>()
  for (const node of nodes) {
    let offset = node.y
    for (const flow of flows.filter((f) => f.from === node.index).sort((a, b) => center(nodes[a.to]!) - center(nodes[b.to]!))) {
      sourceY.set(flow, offset)
      offset += flow.value * scale
    }
    offset = node.y
    for (const flow of flows.filter((f) => f.to === node.index).sort((a, b) => center(nodes[a.from]!) - center(nodes[b.from]!))) {
      targetY.set(flow, offset)
      offset += flow.value * scale
    }
  }

  const links = flows.map((flow) => ({
    index: flow.index,
    source: nodes[flow.from]!,
    target: nodes[flow.to]!,
    value: flow.value,
    width: flow.value * scale,
    sourceY: sourceY.get(flow)!,
    targetY: targetY.get(flow)!,
  }))
  return { nodes, links, height }
}

function ribbon(link: SankeyLink): string {
  const x0 = link.source.x + NODE_WIDTH
  const x1 = link.target.x
  const mid = (x0 + x1) / 2
  const [s0, s1, t0, t1] = [link.sourceY, link.sourceY + link.width, link.targetY, link.targetY + link.width]
  return `M${x0},${s0}C${mid},${s0} ${mid},${t0} ${x1},${t0}L${x1},${t1}C${mid},${t1} ${mid},${s1} ${x0},${s1}Z`
}

const percent = (part: number, whole: number) => `${((part / whole) * 100).toFixed(1)}%`

/** Bands sized by value between columns of nodes; hovering a node or band highlights its flows. */
export function SankeyChart({
  data, from = "from", to = "to", value = "value", height = 320, colors, format = formatValue, title, className, style,
}: SankeyChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [pointer, setPointer] = useState<Hover | null>(null)
  const layout = layoutSankey(data, { from, to, value }, { width, height, colors, format })
  const { nodes, links } = layout
  const sources = nodes.filter((node) => node.depth === 0)
  const total = sources.reduce((sum, node) => sum + node.value, 0)
  // New data can leave the pointer on a node or band that no longer exists.
  const hover = pointer && (pointer.kind === "link" ? links[pointer.index] : nodes[pointer.index]) ? pointer : null

  const lit = (link: SankeyLink) =>
    hover === null || (hover.kind === "link" ? hover.index === link.index : link.source.index === hover.index || link.target.index === hover.index)
  const track = (kind: Hover["kind"], index: number) => (event: PointerEvent<SVGElement>) => {
    const box = ref.current!.getBoundingClientRect()
    setPointer({ kind, index, x: event.clientX - box.left, y: event.clientY - box.top })
  }
  const leave = () => setPointer(null)

  const tip = (() => {
    if (!hover) return null
    if (hover.kind === "link") {
      const link = links[hover.index]!
      return {
        title: `${link.source.name} → ${link.target.name}`,
        rows: [["Flow", format(link.value)], [`Share of ${link.source.name}`, percent(link.value, link.source.value)]],
      }
    }
    const node = nodes[hover.index]!
    const rows = [["Total", format(node.value)]]
    if (total > 0 && !(node.depth === 0 && sources.length === 1)) rows.push(["Share of all", percent(node.value, total)])
    return { title: node.name, rows }
  })()
  const flip = hover !== null && hover.x + 200 > width

  return (
    <div ref={ref} className={["ck-chart", "ck-sankey", className].filter(Boolean).join(" ")} style={style}>
      {width > 0 && (
        <svg width={width} height={layout.height} role="img" aria-label={title}>
          {links.map((link) => (
            <path
              key={link.index} d={ribbon(link)} className="ck-sankey-link"
              style={{ fill: link.target.color, fillOpacity: lit(link) ? (hover ? 0.55 : 0.35) : 0.1 }}
              onPointerMove={track("link", link.index)} onPointerLeave={leave}
            />
          ))}
          {nodes.map((node) => {
            const x = node.labelLeft ? node.x - 8 : node.x + NODE_WIDTH + 8
            return (
              <g key={node.index} onPointerMove={track("node", node.index)} onPointerLeave={leave}>
                <rect x={node.x} y={node.y} width={NODE_WIDTH} height={node.height} rx={Math.min(3, node.height / 2)} style={{ fill: node.color }} />
                <rect x={node.x - 4} y={node.y - 4} width={NODE_WIDTH + 8} height={node.height + 8} fill="transparent" />
                <text x={x} y={node.y + node.height / 2} textAnchor={node.labelLeft ? "end" : "start"}>
                  <tspan className="ck-sankey-name" x={x} dy="-0.25em">{node.name}</tspan>
                  <tspan className="ck-sankey-value" x={x} dy="1.3em">{format(node.value)}</tspan>
                </text>
              </g>
            )
          })}
        </svg>
      )}
      {hover && tip && (
        <div className="ck-tooltip" style={{ top: hover.y + 14, left: flip ? undefined : hover.x + 14, right: flip ? width - hover.x + 14 : undefined }}>
          <div className="ck-tooltip-title">{tip.title}</div>
          {tip.rows.map(([label, text]) => (
            <div key={label} className="ck-tooltip-row"><span>{label}</span><span>{text}</span></div>
          ))}
        </div>
      )}
    </div>
  )
}
