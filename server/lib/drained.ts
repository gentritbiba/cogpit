import type { ServerResponse } from "node:http"

/** Resolves once a response whose `write` returned false can take more, or its reader is gone. */
export function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      res.off("drain", check)
      res.off("close", finish)
      resolve()
    }
    const check = () => { if (res.destroyed || !res.writableNeedDrain) finish() }
    res.on("drain", check)
    res.on("close", finish)
    check()
  })
}
