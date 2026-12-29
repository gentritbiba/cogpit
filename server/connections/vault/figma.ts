import { isRecord } from "../../../shared/objects"
import { discard, fetchOnce, parseJson, RequestError, responseChunks, responseText, safeUrl, type Fetch } from "./http"
import { withoutSecrets } from "./redact"
import { VaultError, type UpstreamResult, type UpstreamTool, type UpstreamTarget } from "./types"

export const FIGMA_API = "https://api.figma.com/v1/"

const node = {
  file: { type: "string", description: "A Figma design, file or board URL, or the file key." },
  nodeId: { type: "string", description: "Node ID such as 1:2. Overrides node-id in the link." },
}

function readTool(name: string, description: string, properties: Record<string, unknown>, required: string[]): UpstreamTool {
  return {
    name, description, annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  }
}

export const FIGMA_TOOLS = [
  readTool("whoami", "Identify the connected Figma account.", {}, []),
  readTool("get_design_context", "Read Figma layers, styles and components. Without a node, start with pages and top-level frames.", {
    ...node, depth: { type: "integer", minimum: 1, maximum: 10, default: 2 },
  }, ["file"]),
  readTool("get_screenshot", "Render one Figma node as a PNG. Supply a link containing node-id or a separate nodeId.", node, ["file"]),
]

function selection({ file, nodeId }: Record<string, unknown>) {
  const link = safeUrl(file)
  let key = file
  if (link) {
    if (link.origin !== "https://www.figma.com" && link.origin !== "https://figma.com") throw invalidFile()
    key = /^\/(?:file|design|board)\/([a-zA-Z0-9]+)(?:\/|$)/.exec(link.pathname)?.[1]
    nodeId ??= link.searchParams.get("node-id") ?? undefined
  }
  if (typeof key !== "string" || !/^[a-zA-Z0-9]{1,128}$/.test(key)) throw invalidFile()
  if (nodeId === undefined) return { key, id: null }
  if (typeof nodeId !== "string" || !/^\d{1,20}[:-]\d{1,20}$/.test(nodeId)) {
    throw new VaultError("BAD_REQUEST", "Use a Figma node ID such as 1:2 or 1-2.")
  }
  return { key, id: nodeId.replace("-", ":") }
}

function invalidFile() {
  return new VaultError("BAD_REQUEST", "Provide a Figma file key or a link to a Figma design, file or board.")
}

async function screenshot(fetch: Fetch, source: unknown, signal: AbortSignal, maxBytes: number): Promise<UpstreamResult> {
  const url = safeUrl(source)
  if (!url || url.protocol !== "https:" || url.port || !/(?:\.figma\.com|\.s3[.-][a-z0-9-]+\.amazonaws\.com|\.s3\.amazonaws\.com)$/.test(url.hostname)) {
    throw new VaultError("UPSTREAM", "Figma could not render that node. Check its ID and visibility.")
  }
  // The export is already signed. Never forward the Figma token to storage.
  const response = await fetchOnce(fetch, url, { signal, credentials: "omit" })
  if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "image/png") {
    discard(response)
    throw new VaultError("UPSTREAM", "Figma did not return a PNG.")
  }
  const parts: Uint8Array[] = []
  for await (const part of responseChunks(response, Math.min(maxBytes, 5 * 1024 * 1024), signal)) parts.push(part)
  const bytes = Buffer.concat(parts)
  if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new VaultError("UPSTREAM", "Figma returned an invalid PNG.")
  return { content: [{ type: "image", mimeType: "image/png", data: bytes.toString("base64") }] }
}

export async function callFigma(
  target: UpstreamTarget,
  { name, arguments: args }: { name: string; arguments: Record<string, unknown> },
  fetch: Fetch,
  signal: AbortSignal,
  maxBytes: number,
): Promise<UpstreamResult> {
  if (target.url.href !== FIGMA_API || !FIGMA_TOOLS.some((tool) => tool.name === name)) {
    throw new VaultError("BAD_REQUEST", "Unknown Figma service or tool.")
  }
  const header = await target.login.current()
  if (!header || header.name !== "x-figma-token") throw new VaultError("NOT_CONNECTED", "Connect Figma Files first.")

  const read = async (url: URL) => {
    const response = await fetchOnce(fetch, url, { signal, headers: { "X-Figma-Token": header.value } })
    if (!response.ok) {
      discard(response)
      if (response.status === 401 || (response.status === 403 && name === "whoami")) {
        throw await target.login.end({ said: "Check the token and its current_user:read permission.", codes: [] })
      }
      if (response.status === 403 || response.status === 404) {
        throw new VaultError("UPSTREAM", "Check the Figma link, file access and the token’s file_content:read permission.")
      }
      if (response.status === 429) throw new RequestError("busy")
      throw new VaultError("UPSTREAM", `Figma could not complete the request (HTTP ${response.status}).`)
    }
    const data = withoutSecrets(parseJson(await responseText(response, maxBytes, signal)), [header.secret])
    if (!isRecord(data)) throw new VaultError("UPSTREAM", "Figma returned an invalid response.")
    return data
  }

  let result: unknown
  if (name === "whoami") {
    const user = await read(new URL("me", target.url))
    if (typeof user.id !== "string" || !user.id) throw new VaultError("UPSTREAM", "Figma did not identify the account.")
    result = { id: user.id, email: user.email, handle: user.handle }
  } else {
    const { key, id } = selection(args)
    if (name === "get_screenshot") {
      if (!id) throw new VaultError("BAD_REQUEST", "Choose a Figma node for the screenshot.")
      const url = new URL(`images/${key}`, target.url)
      url.searchParams.set("ids", id)
      url.searchParams.set("format", "png")
      const { images } = await read(url)
      return screenshot(fetch, isRecord(images) && images[id], signal, maxBytes)
    }
    const depth = args.depth ?? 2
    if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 1 || depth > 10) {
      throw new VaultError("BAD_REQUEST", "Use a depth from 1 to 10.")
    }
    const url = new URL(`files/${key}${id ? "/nodes" : ""}`, target.url)
    if (id) url.searchParams.set("ids", id)
    url.searchParams.set("depth", String(depth))
    const data = await read(url)
    if (id && (!isRecord(data.nodes) || !data.nodes[id])) throw new VaultError("UPSTREAM", "Figma could not find that node.")
    result = data
  }
  return { content: [{ type: "text", text: JSON.stringify(result) }] }
}
