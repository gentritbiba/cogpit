import { useEffect, useState } from "react"
import { authFetch } from "@/lib/auth"
import { IMAGE_EXTENSIONS } from "@/components/timeline/localMedia"
import { Spinner } from "@/components/ui/Spinner"

const POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'"

// Each embedded copy is serialized into srcDoc, even when the request is shared.
const MAX_EMBEDDED_CHARS = 32 * 1024 * 1024

function projectAsset(file: string, url: string): string | null {
  if (!url || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(url)) return null
  const parts = url.startsWith("/") ? [] : file.split("/").slice(0, -1)
  try {
    for (const part of decodeURIComponent(url.split(/[?#]/)[0]).split("/")) {
      if (part.includes("\\") || part.includes(":") || part.includes("\0")) return null
      if (part === "..") {
        if (!parts.length) return null
        parts.pop()
      } else if (part && part !== ".") parts.push(part)
    }
  } catch {
    return null
  }
  return parts.join("/")
}

async function imageData(cwd: string, path: string, signal: AbortSignal): Promise<string> {
  const separator = cwd.includes("\\") ? "\\" : "/"
  const fullPath = [cwd.replace(/[\\/]+$/, ""), ...path.split("/")].join(separator)
  const response = await authFetch(`/api/local-file?path=${encodeURIComponent(fullPath)}`, { signal })
  if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) return ""
  if (Number(response.headers.get("content-length")) * 4 / 3 > MAX_EMBEDDED_CHARS) {
    await response.body?.cancel()
    return ""
  }
  const blob = await response.blob()
  if (blob.size * 4 / 3 > MAX_EMBEDDED_CHARS) return ""
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

async function stylesheet(cwd: string, path: string, signal: AbortSignal): Promise<string> {
  const response = await authFetch(
    `/api/project-file?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`, { signal },
  )
  return response.ok ? (await response.json()).content : ""
}

async function previewDocument(cwd: string, file: string, content: string, signal: AbortSignal) {
  const doc = new DOMParser().parseFromString(content, "text/html")
  doc.querySelectorAll("script, base, meta[http-equiv], iframe, frame, object, embed, source").forEach(node => node.remove())
  doc.querySelectorAll("a, area").forEach(node => {
    if (!node.getAttribute("href")?.startsWith("#")) node.removeAttribute("href")
    node.removeAttribute("ping")
  })

  // Resolve assets outside the sandbox so the document never receives a host URL or credentials.
  const assets = new Map<string, Promise<string>>()
  let remaining = MAX_EMBEDDED_CHARS
  const embed = async (node: Element) => {
    const isImage = node.localName === "img"
    const url = node.getAttribute(isImage ? "src" : "href")?.trim() ?? ""
    if (isImage) {
      node.removeAttribute("srcset")
      if (/^data:image\//i.test(url)) return
      node.removeAttribute("src")
    } else {
      node.removeAttribute("href")
      if (!node.getAttribute("rel")?.split(/\s+/).includes("stylesheet")) return
    }
    const path = projectAsset(file, url)
    if (!path) return
    const extension = path.slice(path.lastIndexOf(".")).toLowerCase()
    if (isImage ? !IMAGE_EXTENSIONS.has(extension) : extension !== ".css") return
    let asset = assets.get(path)
    if (!asset) {
      asset = (isImage ? imageData : stylesheet)(cwd, path, signal).catch(() => "")
      assets.set(path, asset)
    }
    const value = await asset
    if (value.length > remaining) assets.set(path, Promise.resolve(""))
    if (!value || value.length > remaining || signal.aborted) return
    remaining -= value.length
    if (isImage) node.setAttribute("src", value)
    else {
      const style = doc.createElement("style")
      style.media = node.getAttribute("media") ?? ""
      style.textContent = value.replace(/<\/style/gi, "<\\/style")
      node.replaceWith(style)
    }
  }
  const nodes = doc.querySelectorAll("link, img").values()
  async function embedNext() {
    for (const node of nodes) {
      if (signal.aborted || !remaining) return
      await embed(node)
    }
  }
  await Promise.all(Array.from({ length: 4 }, embedNext))

  const policy = doc.createElement("meta")
  policy.httpEquiv = "Content-Security-Policy"
  policy.content = POLICY
  doc.head.prepend(policy)
  return "<!doctype html>" + doc.documentElement.outerHTML
}

export function HtmlFilePreview({ cwd, file, content }: { cwd: string; file: string; content: string }) {
  const [srcDoc, setSrcDoc] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    void previewDocument(cwd, file, content, controller.signal).then(html => {
      if (!controller.signal.aborted) setSrcDoc(html)
    }).catch(() => {
      if (!controller.signal.aborted) setSrcDoc("")
    })
    return () => controller.abort()
  }, [cwd, file, content])

  if (srcDoc === null) return <Spinner className="m-auto" />
  if (!srcDoc) return <p role="alert" className="m-auto text-sm">Preview unavailable. Select Edit to view the HTML.</p>
  return (
    <iframe
      title={`Preview of ${file}`}
      sandbox=""
      referrerPolicy="no-referrer"
      className="min-h-0 w-full flex-1 border-0 bg-white [color-scheme:light]"
      srcDoc={srcDoc}
    />
  )
}
