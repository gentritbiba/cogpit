# Developing Cogpit

Cogpit uses Bun for development. Use Bun 1.3.14 to match CI. The npm launcher is a separate package with its own Node.js runtime requirements.

The server also needs its Rust core, `cogpit-core`. Install Rust with [rustup](https://rustup.rs); `rust-toolchain.toml` selects the version. `bun run dev`, `electron:dev`, `test` and `serve` build the core first with `bun run build:core`, and cargo makes repeat builds quick. See [the Rust core design](architecture/rust-core.md).

## Run locally

```bash
bun install
cd packages/cogpit-memory
bun install
cd ../..
bun run dev
```

To work on the Screen panel without letting it drive your own desktop, start
the dev server on the fake screen backend: two synthetic displays that draw
the pointer and what is typed, and record every event.

```bash
COGPIT_DEV_SCREEN_BACKEND=fake bun run dev
```

`vite.config.ts` reads it and both dev plugins pass it to the core; packaged
apps never read it. Processes the dev server starts inherit the variable, so
a Cogpit run from one of its terminals uses the fake screen too.

For the Electron desktop app:

```bash
bun run electron:dev
```

## Build and package

```bash
# Build the web app with production type checks
bun run build

# Build and serve the web app
bun run serve

# Build a local macOS package for this Mac's architecture
bun run electron:package
```

Desktop packages carry a release build of `cogpit-core` in `resources/bin/`. The packaging commands build it and stage it in `core-dist/<platform>-<arch>/` first (`bun run build:core --release --stage`); electron-builder refuses to package an app without it or without `NOTICE` in `resources/`.

For local builds, `electron:update` and `electron:package` use a valid Apple Development identity from the login keychain, then Developer ID Application if available. If several match, set `COGPIT_MAC_IDENTITY` to the desired fingerprint from `security find-identity -v -p codesigning`. Both fail if the built app is not signed by that identity, or if its certificate was not issued by Apple. `electron:update` also checks the replacement against the installed app’s designated requirement, once after building and again just before replacing it. Keep the same identity across updates. Both mark the bundle as a local build, so it does not replace itself with a public release.

With no usable identity, or with `COGPIT_MAC_IDENTITY=-`, local builds use ad-hoc signing. The updater refuses to downgrade an existing certificate signature. Public releases currently use ad-hoc signing too. On the first switch to certificate signing, or after an ad-hoc update, remove any stale Cogpit entries from Accessibility and Screen Recording in System Settings, add the installed app again and restart it.

`bun run electron:package:signed` uses a local Developer ID and builds the host targets. It requires a paid Apple Developer account and signing credentials. The [release workflow](../.github/workflows/release.yml) builds the distribution artifacts for each supported platform.

### Update your installed Mac app

```bash
bun run electron:update
```

This builds the current checkout, including uncommitted changes, and updates `/Applications/Cogpit.app`. It packages an app bundle directly, so there is no DMG to mount or drag into Applications. It uses your current Bun architecture and needs no Apple Developer membership. It does not fetch Git changes, publish a release, or change your app data.

If Cogpit is open, the command stages the build and leaves a detached installer waiting for you to quit with **Cmd+Q**. Closing the window alone does not quit the Mac app. After the app and its helpers exit, the installer replaces the bundle and reopens Cogpit. You can run the command from Cogpit's terminal; the installer survives the app quitting. If Cogpit is already closed, installation completes immediately.

Use `bun run electron:update --app "$HOME/Applications/Cogpit.app"` for a different installation directory. The directory must already exist and be writable without sudo. A second update command refuses to start while one is building or waiting. Installer output is appended to `~/.cogpit/local-update.log`. Temporary build files are removed after success; a failed replacement restores the previous bundle. If interrupted before replacement, rerunning the command clears the abandoned build. An interrupted replacement that leaves two app copies requires inspection before retrying.

Installs from a release update themselves in the app (Cogpit swaps the bundle on macOS). This command installs your own checkout; an app it installed only points to new releases instead of installing them.

## Check a change

The root and cogpit-memory have separate test suites. Install the package's development dependencies before running its checks.

```bash
bun run lint
bun run typecheck
bun run check:agents
bun run test

cargo fmt --all --check
cargo clippy --all-targets -- -D warnings
cargo test

cd packages/cogpit-memory
bun test
```

On Bun 1.4.0-canary.1, the package's sqlite-backed `search-index.test.ts`, `commands/search.test.ts`, and `commands/index-cmd.test.ts` can report all tests passing and then crash during teardown. Run those files individually to read their results.

See [ARCHITECTURE.md](../ARCHITECTURE.md) for the agent layer and shared route registry, and the [plugin guide](plugins.md) for adding workspace panels.
