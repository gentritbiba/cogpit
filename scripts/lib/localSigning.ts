import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export type Codesign = (args: string[]) => { status: number | null; output: string }

const codesign: Codesign = (args) => {
  const result = spawnSync("/usr/bin/codesign", args, { encoding: "utf8" })
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` }
}

export function chooseLocalIdentity(listing: string, requested?: string): string {
  const identities = new Map<string, string>()
  for (const line of listing.split("\n")) {
    const match = line.match(/^\s*\d+\) ([A-F0-9]{40}) "((?:Apple Development|Developer ID Application): [^"]+)"\s*$/i)
    if (match) identities.set(match[1].toUpperCase(), match[2])
  }
  if (requested) {
    if (requested === "-" || identities.has(requested.toUpperCase())) return requested.toUpperCase()
    throw new Error("COGPIT_MAC_IDENTITY must be a valid Apple Development or Developer ID Application fingerprint from security find-identity -v -p codesigning.")
  }
  const development = [...identities].filter(([, name]) => name.startsWith("Apple Development:"))
  const choices = development.length ? development : [...identities]
  if (choices.length > 1) throw new Error("Multiple signing identities. Set COGPIT_MAC_IDENTITY to the desired fingerprint from security find-identity -v -p codesigning.")
  return choices[0]?.[0] ?? "-"
}

export function localSigningIdentity(): string {
  const listing = execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" })
  const identity = chooseLocalIdentity(listing, process.env.COGPIT_MAC_IDENTITY)
  if (identity === "-") console.warn("Using ad-hoc signing. macOS privacy permissions may need to be granted again after each update.")
  return identity
}

/** electron-builder options for a local build; ad-hoc goes through build/adHocSign.mjs because electron-builder looks "-" up as a certificate name first. */
export function localBuilderConfig(root: string, identity: string) {
  return {
    extends: join(root, "electron-builder.yml"),
    forceCodeSigning: true,
    afterPack: join(root, "build/localBuild.mjs"),
    mac: { identity, notarize: false, ...(identity === "-" && { sign: join(root, "build/adHocSign.mjs") }) },
  }
}

export function designatedRequirement(display: string): string | undefined {
  return display.match(/^(?:# )?designated => (.+)$/m)?.[1]
}

function requirement(app: string, run: Codesign): string {
  const display = run(["-dr", "-", app])
  const rule = designatedRequirement(display.output)
  if (display.status !== 0 || !rule) throw new Error(`Could not read the signing requirement for ${app}`)
  return rule
}

/** "-" for an ad-hoc signature, else the SHA-1 fingerprint of the leaf certificate, as security find-identity lists it. */
export function signerOf(app: string, run: Codesign = codesign): string {
  const details = run(["-dv", app])
  if (details.status !== 0) throw new Error(`Could not read the signature of ${app}`)
  if (/^Signature=adhoc$/m.test(details.output)) return "-"
  const directory = mkdtempSync(join(tmpdir(), "cogpit-signer-"))
  try {
    const prefix = join(directory, "cert")
    if (run(["-d", `--extract-certificates=${prefix}`, app]).status !== 0 || !existsSync(`${prefix}0`)) {
      throw new Error(`Could not read the signing certificate of ${app}`)
    }
    return createHash("sha1").update(readFileSync(`${prefix}0`)).digest("hex").toUpperCase()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const describeSigner = (identity: string) => identity === "-" ? "an ad-hoc signature" : `certificate ${identity}`

export function verifySignature(app: string, identity: string, run: Codesign = codesign): void {
  if (run(["--verify", "--deep", "--strict", app]).status !== 0) throw new Error(`${app} has an invalid signature.`)
  const actual = signerOf(app, run)
  if (actual !== identity) throw new Error(`${app} is signed with ${describeSigner(actual)}, expected ${describeSigner(identity)}.`)
  if (identity !== "-" && run(["--verify", "-R=anchor apple generic", app]).status !== 0) {
    throw new Error(`${app} is signed with a certificate Apple did not issue.`)
  }
}

export function verifyLocalSigning(app: string, staged: string, identity: string, run: Codesign = codesign): void {
  verifySignature(staged, identity, run)
  const installed = existsSync(app) ? signerOf(app, run) : "-"
  if (installed === "-") {
    if (identity !== "-") console.log("First stable signature. Re-grant any stale macOS permissions once after installing.")
    return
  }
  if (identity === "-") throw new Error("Refusing to replace a certificate-signed Cogpit with an ad-hoc build. Set COGPIT_MAC_IDENTITY to the installed app's signing identity.")
  if (run(["--verify", `-R=${requirement(app, run)}`, staged]).status !== 0) {
    throw new Error("Local signature verification failed. Refusing to replace Cogpit. Check that the signing identity matches the installed app.")
  }
}
