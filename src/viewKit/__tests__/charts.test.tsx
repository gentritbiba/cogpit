import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { AreaChart, BarChart, LineChart, ScatterChart } from "../charts/cartesian"
import { PieChart } from "../charts/pie"
import { layoutSankey, NODE_WIDTH, SankeyChart } from "../charts/sankey"
import { dateOf, resolveSeries, xKindOf } from "../charts/data"
import { Tex } from "../math"

// jsdom lays nothing out; charts draw once their box has a width.
beforeAll(() => { Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 600 }) })
afterAll(() => { delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth })
afterEach(cleanup)

const sales = [
  { month: "2026-03-01", revenue: 1800, cost: 1100 },
  { month: "2026-01-01", revenue: 1200, cost: 900 },
  { month: "2026-02-01", revenue: 1500, cost: null },
]
const channels = [{ channel: "Search", visits: 21000, signups: 2730 }, { channel: "Social", visits: 14200, signups: 1278 }]

/** The chart's hover surface: the last rect in its plot. */
const surface = (container: HTMLElement) => [...container.querySelectorAll("svg > g > rect")].at(-1)!

describe("chart data", () => {
  it("tells numbers, dates and categories apart", () => {
    expect(xKindOf([1, 2.5, null])).toBe("number")
    expect(xKindOf(["2026-01", "2026-02-03", new Date()])).toBe("time")
    expect(xKindOf(["Search", "2026-01"])).toBe("category")
  })

  it("reads a bare day as local midnight", () => {
    expect([dateOf("2026-03-01").getFullYear(), dateOf("2026-03-01").getMonth(), dateOf("2026-03-01").getHours()]).toEqual([2026, 2, 0])
    expect(dateOf("2026-03").getDate()).toBe(1)
  })

  it("names and colors series", () => {
    expect(resolveSeries(["a", { key: "b", label: "B", color: "red" }])).toEqual([
      { key: "a", label: "a", color: "var(--chart-1)" },
      { key: "b", label: "B", color: "red" },
    ])
    expect(resolveSeries("a", ["#111"])).toEqual([{ key: "a", label: "a", color: "#111" }])
  })
})

describe("cartesian charts", () => {
  it("draws a line per series in date order, with a legend and a tooltip", () => {
    const { container } = render(<LineChart data={sales} x="month" y={["revenue", { key: "cost", label: "Cost" }]} title="Sales" />)
    expect(screen.getByRole("img", { name: "Sales" })).toBeInTheDocument()
    expect(container.querySelector(".ck-legend")).toHaveTextContent("revenueCost")
    const [revenue] = [...container.querySelectorAll("path")].map((path) => path.getAttribute("d")!)
    const xs = [...revenue!.matchAll(/[ML]([\d.]+),/g)].map((match) => Number(match[1]))
    expect(xs).toEqual([...xs].sort((a, b) => a - b))
    fireEvent.pointerMove(surface(container), { clientX: 0 })
    expect(container.querySelector(".ck-tooltip")).toHaveTextContent(/Jan 1, 2026.*revenue1,200.*Cost900/)
    fireEvent.pointerLeave(surface(container))
    expect(container.querySelector(".ck-tooltip")).toBeNull()
  })

  it("leaves a gap where a value is missing", () => {
    const { container } = render(<LineChart data={sales} x="month" y="cost" />)
    expect(container.querySelector("path")!.getAttribute("d")!.match(/M/g)).toHaveLength(2)
  })

  it("groups bars per category and stacks them on request", () => {
    const grouped = render(<BarChart data={channels} x="channel" y={["visits", "signups"]} />)
    expect(grouped.container.querySelectorAll("rect[rx]")).toHaveLength(4)
    expect(grouped.container.querySelector(".ck-axis")).toHaveTextContent(/SearchSocial/)
    grouped.unmount()
    const stacked = render(<BarChart data={channels} x="channel" y={["visits", "signups"]} stacked />)
    const bars = [...stacked.container.querySelectorAll("rect[rx]")]
    expect(new Set(bars.map((bar) => bar.getAttribute("x"))).size).toBe(2)
  })

  it("gives custom marks the plot's scales", () => {
    const { container } = render(
      <AreaChart data={channels} x="channel" y="visits">
        {({ x, y, width, height }) => <circle data-testid="mark" cx={x("Social")} cy={y(14200)} r={width > 0 && height > 0 ? 3 : 0} />}
      </AreaChart>,
    )
    const mark = screen.getByTestId("mark")
    expect(Number(mark.getAttribute("cx"))).toBeGreaterThan(0)
    expect(mark.getAttribute("r")).toBe("3")
    expect(mark.closest("g[clip-path]")).not.toBeNull()
    expect(container.querySelector("clipPath")).not.toBeNull()
  })

  it("sizes scatter points by a key", () => {
    const { container } = render(<ScatterChart data={[{ x: 1, y: 2, w: 1 }, { x: 2, y: 3, w: 100 }]} x="x" y="y" size="w" />)
    const radii = [...container.querySelectorAll("circle")].map((circle) => Number(circle.getAttribute("r")))
    expect(radii).toEqual([3, 14])
  })
})

describe("pie chart", () => {
  it("shows each slice's value and share, and the total in a donut", () => {
    const { container } = render(<PieChart data={channels} label="channel" value="visits" donut />)
    expect(container.querySelectorAll("path")).toHaveLength(2)
    expect(container.querySelector(".ck-pie-legend")).toHaveTextContent(/Search21,00060%.*Social14,20040%/)
    expect(container.querySelector(".ck-pie-total")).toHaveTextContent("35,200")
    fireEvent.pointerEnter(container.querySelectorAll("path")[1]!)
    expect(container.querySelector(".ck-pie-total")).toHaveTextContent("14,200")
  })
})

const pay = [
  { from: "Gross", to: "Tax", value: 40 },
  { from: "Gross", to: "Net", value: 60 },
  { from: "Tax", to: "PAYE", value: 30 },
  { from: "Tax", to: "USC", value: 10 },
]

describe("sankey chart", () => {
  const keys = { from: "from", to: "to", value: "value" }
  const layout = (rows: typeof pay) => layoutSankey(rows, keys, { width: 600, height: 320, format: String })

  it("puts each node in the column of its longest path, sized by its larger side", () => {
    const { nodes, links } = layout([...pay, { from: "Gross", to: "USC", value: 5 }])
    const byName = Object.fromEntries(nodes.map((node) => [node.name, node]))
    expect(nodes.map((node) => [node.name, node.depth, node.value])).toEqual([
      ["Gross", 0, 105], ["Tax", 1, 40], ["Net", 1, 60], ["PAYE", 2, 30], ["USC", 2, 15],
    ])
    expect(byName.Tax!.x).toBe(byName.Net!.x)
    expect(byName.Gross!.x).toBeLessThan(byName.Tax!.x)
    expect(byName.Tax!.x).toBeLessThan(byName.USC!.x)
    expect(byName.Gross!.labelLeft).toBe(true)
    expect(links).toHaveLength(5)
    const fromGross = links.filter((link) => link.source.name === "Gross").sort((a, b) => a.target.y + a.target.height / 2 - (b.target.y + b.target.height / 2))
    const slots = fromGross.map((link) => link.sourceY)
    expect(slots).toEqual([...slots].sort((a, b) => a - b))
  })

  it("keeps nodes apart and inside the chart", () => {
    const { nodes } = layout(pay)
    for (const column of [0, 1, 2]) {
      const placed = nodes.filter((node) => node.depth === column).sort((a, b) => a.y - b.y)
      placed.slice(1).forEach((node, n) => expect(node.y).toBeGreaterThanOrEqual(placed[n]!.y + placed[n]!.height))
      for (const node of placed) {
        expect(node.y).toBeGreaterThanOrEqual(0)
        expect(node.y + node.height).toBeLessThanOrEqual(320)
        expect(node.x + NODE_WIDTH).toBeLessThanOrEqual(600)
      }
    }
  })

  it("merges repeated flows and drops loops, self flows and empty values", () => {
    const { nodes, links } = layout([
      { from: "A", to: "B", value: 3 },
      { from: "A", to: "B", value: 2 },
      { from: "B", to: "A", value: 1 },
      { from: "B", to: "B", value: 1 },
      { from: "B", to: "C", value: 0 },
      { from: "B", to: "D", value: Number.NaN },
    ])
    expect(nodes.map((node) => node.name)).toEqual(["A", "B"])
    expect(links.map((link) => [link.source.name, link.target.name, link.value])).toEqual([["A", "B", 5]])
  })

  it("labels nodes with their totals and explains a hovered flow", () => {
    const { container } = render(<SankeyChart data={pay} title="Pay" colors={{ Net: "green" }} format={(v) => `€${v}`} />)
    expect(screen.getByRole("img", { name: "Pay" })).toBeInTheDocument()
    expect(container.querySelector("svg")).toHaveTextContent(/Gross€100.*Tax€40.*Net€60.*PAYE€30.*USC€10/)
    const bands = [...container.querySelectorAll<SVGPathElement>(".ck-sankey-link")]
    expect(bands).toHaveLength(4)
    expect(bands[1]!.style.fill).toBe("green")
    fireEvent.pointerMove(bands[0]!, { clientX: 10, clientY: 10 })
    expect(container.querySelector(".ck-tooltip")).toHaveTextContent("Gross → TaxFlow€40Share of Gross40.0%")
    expect(Number(bands[0]!.style.fillOpacity)).toBeGreaterThan(Number(bands[1]!.style.fillOpacity))
    fireEvent.pointerLeave(bands[0]!)
    expect(container.querySelector(".ck-tooltip")).toBeNull()
  })

  it("grows taller than asked when a column holds more labeled nodes than fit", () => {
    const equal = Array.from({ length: 27 }, (_, n) => ({ from: "Source", to: `Out ${n}`, value: 1 }))
    const uneven = Array.from({ length: 8 }, (_, n) => ({ from: "Source", to: `Out ${n}`, value: n === 0 ? 1000 : 1 }))
    for (const rows of [equal, uneven]) {
      const { nodes, links, height } = layout(rows)
      expect(height).toBeGreaterThanOrEqual(320)
      expect(links.every((link) => link.width > 0)).toBe(true)
      const outs = nodes.filter((node) => node.depth === 1).sort((a, b) => a.y - b.y)
      outs.slice(1).forEach((node, n) => expect(node.y).toBeGreaterThanOrEqual(outs[n]!.y + outs[n]!.height))
      expect(outs.at(-1)!.y + outs.at(-1)!.height).toBeLessThanOrEqual(height)
    }
    expect(layout(equal).height).toBeGreaterThan(320)
  })

  it("drops the tooltip when new data removes what the pointer was on", () => {
    const { container, rerender } = render(<SankeyChart data={pay} />)
    fireEvent.pointerMove(container.querySelectorAll(".ck-sankey-link")[3]!, { clientX: 10, clientY: 10 })
    expect(container.querySelector(".ck-tooltip")).not.toBeNull()
    rerender(<SankeyChart data={pay.slice(0, 2)} />)
    expect(container.querySelector(".ck-tooltip")).toBeNull()
    rerender(<SankeyChart data={[]} />)
    expect(container.querySelector("path")).toBeNull()
  })

  it("draws nothing without flows", () => {
    const { container } = render(<SankeyChart data={[{ from: "A", to: "B", value: 0 }]} />)
    expect(container.querySelector("path")).toBeNull()
  })
})

describe("Tex", () => {
  it("draws TeX as MathML, inline or as a block", () => {
    const { container } = render(<p><Tex>{"x^2"}</Tex><Tex block tex={"\\frac{1}{2}"} /></p>)
    expect(container.querySelectorAll("math")).toHaveLength(2)
    expect(container.querySelector("div.ck-tex-block math")).not.toBeNull()
    expect(container.querySelector(".katex-html")).toBeNull()
  })
})
