import { join } from "node:path"
import { createLocalVault } from "./local"
import type { Vault } from "./types"

/** The vault kept in `dir`, beside the store, not opened yet. */
export function openVault(dir: string): Vault {
  return createLocalVault({ dir: join(dir, "vault") })
}
