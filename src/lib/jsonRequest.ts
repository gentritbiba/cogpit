import { authFetch, jsonFetch } from "@/lib/auth"
import type { DevicePin } from "@/lib/device"
import { readJson } from "@/lib/httpJson"

/** What a change came to: the server's answer, or why it refused, with its error code when it gave one. */
export type JsonResult<T> = { ok: true; value: T } | { ok: false; error: string; code: string | null }

/** Sends a change to an endpoint on the active device, or on the one a flow is pinned to. */
export async function requestJson<T>(
  path: string,
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body?: unknown,
  pin?: DevicePin,
): Promise<JsonResult<T>> {
  let res: Response
  try {
    res = await (body === undefined ? authFetch(path, { method, pin }) : jsonFetch(path, body, { method, pin }))
  } catch {
    return { ok: false, error: "Could not reach the server.", code: null }
  }
  const data = await readJson(res)
  if (res.ok && (data || res.status === 204)) return { ok: true, value: data as T }
  const error = typeof data?.error === "string" && data.error ? data.error : `Request failed (${res.status})`
  return { ok: false, error, code: typeof data?.code === "string" ? data.code : null }
}
