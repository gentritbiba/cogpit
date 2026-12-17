// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { chooseLocalIdentity, designatedRequirement, localBuilderConfig, signerOf, verifyLocalSigning, verifySignature, type Codesign } from "../../scripts/lib/localSigning"
import { packageMac } from "../../scripts/lib/packageMac"

const signAsync = vi.hoisted(() => vi.fn())
vi.mock("@electron/osx-sign", () => ({ signAsync }))

const dev = "A".repeat(40)
const dist = "B".repeat(40)
const listing = `
  1) ${dev} "Apple Development: Example (ABC)"
  2) ${dist} "Developer ID Application: Example (DEF)"
  3) ${"C".repeat(40)} "Developer ID Installer: Example (DEF)"
  3 valid identities found`

const certificate = Buffer.from("leaf certificate")
const fingerprint = createHash("sha1").update(certificate).digest("hex").toUpperCase()

let root: string
const installedApp = () => join(root, "Cogpit.app")
const stagedApp = () => join(root, "staged", "Cogpit.app")

/** A stand-in for /usr/bin/codesign: the staged build is signed by leaf, the installed app by installedLeaf (null is ad hoc). */
function codesign({
  leaf = certificate as Buffer | null,
  installedLeaf = certificate as Buffer | null,
  valid = true,
  appleAnchor = true,
  installed = `identifier "com.cogpit.app" and certificate leaf = H"${fingerprint}"`,
  meetsInstalled = true,
} = {}): Codesign {
  const status = (ok: boolean) => ({ status: ok ? 0 : 1, output: "" })
  return (args) => {
    const signer = args.at(-1) === installedApp() ? installedLeaf : leaf
    if (args[0] === "--verify") {
      if (args[1] === "-R=anchor apple generic") return status(appleAnchor && signer !== null)
      return status(args[1].startsWith("-R=") ? meetsInstalled : valid)
    }
    if (args[0] === "-dv") return { status: 0, output: signer ? "Authority=Apple Development: Example (ABC)\n" : "Signature=adhoc\n" }
    if (args[0] === "-dr") return { status: 0, output: `designated => ${installed}\n` }
    if (signer) writeFileSync(`${args[1].slice("--extract-certificates=".length)}0`, signer)
    return status(true)
  }
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "cogpit-local-signing-")) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe("local Mac signing", () => {
  it("recognizes implicit ad-hoc and explicit certificate requirements", () => {
    expect(designatedRequirement('Executable=/A\n# designated => cdhash H"123"\n')).toBe('cdhash H"123"')
    expect(designatedRequirement('designated => identifier "com.cogpit.app" and anchor apple generic\n')).toBe('identifier "com.cogpit.app" and anchor apple generic')
    expect(designatedRequirement("code object is not signed at all")).toBeUndefined()
  })

  it("prefers a unique development identity and only uses ad hoc without a signer", () => {
    expect(chooseLocalIdentity(listing)).toBe(dev)
    expect(chooseLocalIdentity(listing.replace(dev, ""))).toBe(dist)
    expect(chooseLocalIdentity('1) ' + dev + ' "Apple Distribution: Example"')).toBe("-")
    expect(chooseLocalIdentity(listing, "-")).toBe("-")
  })

  it("requires a valid explicit choice when two identities could match", () => {
    const ambiguous = listing.replace("Developer ID Application", "Apple Development")
    expect(() => chooseLocalIdentity(ambiguous)).toThrow("Multiple")
    expect(chooseLocalIdentity(ambiguous, dist.toLowerCase())).toBe(dist)
    expect(() => chooseLocalIdentity(listing, "invalid")).toThrow("COGPIT_MAC_IDENTITY")
  })
})

describe("the signer a build actually got", () => {
  it("reads the leaf certificate's fingerprint, or ad hoc", () => {
    expect(signerOf(stagedApp(), codesign())).toBe(fingerprint)
    expect(signerOf(stagedApp(), codesign({ leaf: null }))).toBe("-")
  })

  it("refuses a certificate other than the selected one", () => {
    expect(() => verifySignature(stagedApp(), fingerprint, codesign())).not.toThrow()
    expect(() => verifySignature(stagedApp(), dev, codesign())).toThrow(`certificate ${fingerprint}, expected certificate ${dev}`)
  })

  it("refuses a certificate when ad hoc was requested, and ad hoc when a certificate was", () => {
    expect(() => verifySignature(stagedApp(), "-", codesign())).toThrow(`certificate ${fingerprint}, expected an ad-hoc signature`)
    expect(() => verifySignature(stagedApp(), fingerprint, codesign({ leaf: null }))).toThrow(`an ad-hoc signature, expected certificate ${fingerprint}`)
    expect(() => verifySignature(stagedApp(), "-", codesign({ leaf: null }))).not.toThrow()
  })

  it("refuses a signature that does not validate", () => {
    expect(() => verifySignature(stagedApp(), fingerprint, codesign({ valid: false }))).toThrow("invalid signature")
  })

  it("refuses a selected certificate that does not chain to Apple", () => {
    expect(() => verifySignature(stagedApp(), fingerprint, codesign({ appleAnchor: false }))).toThrow("Apple did not issue")
  })
})

describe("replacing the installed app", () => {
  beforeEach(() => mkdirSync(installedApp()))

  it("requires the new build to meet the installed app's requirement", () => {
    expect(() => verifyLocalSigning(installedApp(), stagedApp(), fingerprint, codesign())).not.toThrow()
    expect(() => verifyLocalSigning(installedApp(), stagedApp(), fingerprint, codesign({ meetsInstalled: false }))).toThrow("Refusing to replace Cogpit")
  })

  it("checks the signer before the requirement, so a mismatched certificate never installs", () => {
    expect(() => verifyLocalSigning(installedApp(), stagedApp(), dev, codesign())).toThrow(`expected certificate ${dev}`)
  })

  it("does not hold a build to an installed ad-hoc signature", () => {
    const run = codesign({ installedLeaf: null, installed: 'cdhash H"123"', meetsInstalled: false })
    expect(() => verifyLocalSigning(installedApp(), stagedApp(), fingerprint, run)).not.toThrow()
    expect(() => verifyLocalSigning(installedApp(), stagedApp(), "-", codesign({ leaf: null, installedLeaf: null }))).not.toThrow()
  })

  it("refuses to replace a certificate-signed app with an ad-hoc build, whatever its requirement says", () => {
    const run = codesign({ leaf: null, installed: 'identifier "com.cogpit.app"' })
    expect(() => verifyLocalSigning(installedApp(), stagedApp(), "-", run)).toThrow("with an ad-hoc build")
  })

  it("installs a first certificate build where nothing is installed", () => {
    rmSync(installedApp(), { recursive: true })
    expect(() => verifyLocalSigning(installedApp(), stagedApp(), fingerprint, codesign({ meetsInstalled: false }))).not.toThrow()
  })
})

describe("local electron-builder options", () => {
  it("marks every local build and signs ad hoc without a certificate lookup", () => {
    expect(localBuilderConfig(root, fingerprint)).toEqual({
      extends: join(root, "electron-builder.yml"),
      forceCodeSigning: true,
      afterPack: join(root, "build", "localBuild.mjs"),
      mac: { identity: fingerprint, notarize: false },
    })
    expect(localBuilderConfig(root, "-").mac).toEqual({ identity: "-", notarize: false, sign: join(root, "build", "adHocSign.mjs") })
  })

  it("ad-hoc signs whatever certificate electron-builder matched for the name", async () => {
    const hookPath = fileURLToPath(new URL("../../build/adHocSign.mjs", import.meta.url))
    const { default: adHocSign } = await import(/* @vite-ignore */ hookPath) as { default: (options: object) => Promise<void> }
    await adHocSign({ app: "/A.app", identity: dev, platform: "darwin" })
    expect(signAsync).toHaveBeenCalledWith({ app: "/A.app", identity: "-", platform: "darwin" })
  })
})

describe("packaging a local DMG", () => {
  const app = () => join(root, "release", process.arch === "arm64" ? "mac-arm64" : "mac", "Cogpit.app")

  it("marks the bundle as local, verifies it, then builds the DMG from that bundle", () => {
    const calls: string[][] = []
    let config: Record<string, unknown> = {}
    const verify = vi.fn(() => calls.push(["verify"]))
    packageMac(root, fingerprint, (args) => {
      calls.push(args)
      config = JSON.parse(readFileSync(args[args.indexOf("--config") + 1], "utf8"))
    }, verify)
    expect(config).toMatchObject({ afterPack: join(root, "build", "localBuild.mjs"), mac: { identity: fingerprint }, directories: { output: join(root, "release") } })
    expect(calls.map((args) => args.slice(0, 2))).toEqual([["--dir", "--mac"], ["verify"], ["--mac", "dmg"]])
    expect(calls[2]).toEqual(expect.arrayContaining(["--prepackaged", app()]))
    expect(verify).toHaveBeenCalledWith(app(), fingerprint)
  })

  it("builds no DMG from a bundle signed by someone else", () => {
    const electronBuilder = vi.fn()
    expect(() => packageMac(root, "-", electronBuilder, (path, identity) => verifySignature(path, identity, codesign()))).toThrow("expected an ad-hoc signature")
    expect(electronBuilder).toHaveBeenCalledTimes(1)
  })

  it("never verifies a bundle left over from an earlier build", () => {
    mkdirSync(app(), { recursive: true })
    const verify = vi.fn((path: string) => expect(existsSync(path)).toBe(false))
    packageMac(root, fingerprint, () => {}, verify)
    expect(verify).toHaveBeenCalledOnce()
  })
})
