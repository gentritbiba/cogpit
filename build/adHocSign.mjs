// electron-builder mac.sign hook for local ad-hoc builds (scripts/lib/localSigning.ts):
// signs with "-" whatever certificate electron-builder matched against that name.
import { signAsync } from "@electron/osx-sign"

export default function adHocSign(options) {
  return signAsync({ ...options, identity: "-" })
}
