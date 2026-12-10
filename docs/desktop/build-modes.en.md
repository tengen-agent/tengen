# Build Modes and Environment Variables

*[中文](./build-modes.md)*

Tengen Desktop ships in one form: **it never talks to a Tengen server** (serv-less). Account login, subscriptions and credits, the cloud ability marketplace, and the remote model catalog are gone; see [ADR-0156](../adr/0156-desktop-drops-tengen-serv.md).

Everything the client needs runs locally: local sessions, the coding agent, the plugin system, themes, bring-your-own-key models, the IM gateway, the knowledge base, and an ability marketplace served from GitHub repositories.

Ability sources come only from GitHub repositories and the local install state. A distribution registers an optional built-in
source only when `TENGEN_OPEN_MARKETPLACE_REPOSITORY` is explicitly configured; unset, empty, or whitespace-only means
no registration, and there is no hard-coded repository fallback.
Under Abilities → Marketplace sources, users can add multiple GitHub repositories and independently enable,
auto-update, or refresh each source. A failing source does not block others. Same-name abilities retain their
source identities; physical installation conflicts still require explicit resolution instead of silent overwrites.

`TENGEN_OPEN_MARKETPLACE_REPOSITORY` optionally declares the distribution's built-in source.
Removing it does not delete persisted sources or uninstall abilities; existing sources can be disabled in the UI.
Adding sources through the UI does not require rebuilding. Normally omit `TENGEN_OPEN_MARKETPLACE_ARCHIVE_URL`
so it follows the repository and ref. Restart development processes after editing environment files;
subsequent repository content changes only require Refresh. See [GitHub marketplace format](../open-marketplace.md)
for source and upgrade semantics.

---

## Building a package

Windows, macOS, and Linux use the same entry point. It selects the host platform and uses updates from the `tengen-agent/tengen` GitHub Releases page. GitHub ability sources come only from environment configuration, not script defaults.

```bash
cd apps/desktop
bun run dist:opensource
```

To create an unpacked directory for verification:

```bash
bun run dist:opensource -- --target dir
```

Forks can override GitHub and marketplace coordinates in `apps/desktop/.env.opensource`:

```bash
TENGEN_UPDATE_GITHUB_OWNER=your-org
TENGEN_UPDATE_GITHUB_REPO=your-fork
TENGEN_OPEN_MARKETPLACE_REPOSITORY=your-org/your-marketplace
```

Build environments reject `TENGEN_SERVER_URL` and `TENGEN_SITE_URL`: login, the official marketplace, and the remote model catalog are absent from the bundle, and setting them fails the pre-flight check.

## Environment files

No `.env.*` file is tracked in git. `apps/desktop/.env.example` is the variable index — copy it to `.env.development` and edit.

When packaging, `TENGEN_BUILD_ENV=<mode>` selects which `.env.<mode>` to load:

```bash
TENGEN_BUILD_ENV=production bun run pack     # reads .env.production
bun run pack:test                           # same as TENGEN_BUILD_ENV=test
```

Precedence: **inline on the command line > process environment > `.env.<mode>` > `.env` > code defaults**.

### Reference: a typical `.env.production`

This is what our team uses for official releases. Your production endpoint, update source and tenant are almost certainly different:

```bash
TENGEN_UPDATE_PROVIDER=generic
TENGEN_UPDATE_URL=https://releases.tengen.dev/desktop/stable
TENGEN_R2_BUCKET=tengen-releases
TENGEN_R2_PREFIX=desktop/stable
TENGEN_TENANT=common
TENGEN_SPEECH_INPUT_ENABLED=false
```

### Reference: a typical `.env.test`

```bash
# The default provider is stable; override TENGEN_UPDATE_URL for a dedicated test feed.
TENGEN_UPDATE_PROVIDER=generic
TENGEN_UPDATE_URL=https://releases.tengen.dev/desktop/test
```

---

## Variable reference

### Marketplace sources

| Variable | Description |
| --- | --- |
| `TENGEN_OPEN_MARKETPLACE_REPOSITORY` | Optional built-in GitHub source; empty means no registration, with no default repository address |
| `TENGEN_OPEN_MARKETPLACE_REF` | Branch or tag, defaults to `main` |
| `TENGEN_OPEN_MARKETPLACE_ARCHIVE_URL` | Explicit archive URL; derived from repository and ref when omitted |

### Build-time trimming

| Variable | Description |
| --- | --- |
| `TENGEN_SPEECH_INPUT_ENABLED` | Build-wide speech input switch; only `true` / `false`, enabled by default. When enabled, only Windows x64 packages include the Sherpa native engine, the recognition host and the microphone entry; `false` excludes all three. No value bundles the speech model |
| `TENGEN_TENANT` | System-plugin tenant, decides which presets get packaged. See `packages/plugins/tenants.json` |
| `TENGEN_BUILD_ENV` | Selects which `.env.<mode>` to load |

### What default packages leave out

No default package contains speech model data or a Node.js / Python interpreter ([ADR-0164](../adr/0164-on-demand-speech-models.md), [ADR-0165](../adr/0165-local-first-node-python-runtimes.md)). Building and packaging never contact the model or interpreter download sources, and there is no extra "bundled model" or "bundled runtime" build mode:

- Users download the speech model inside the app after confirming; `bun run prepare:speech-models[:dev]` exists only for development and real-model smoke tests.
- Node.js / Python prefer a compatible installation already on the machine; when none exists, users can install a private copy for Tengen from Settings → Environment.
- `TENGEN_VENDOR_PLATFORM` is still a target platform tag for the CLI, IM gateway, native dependencies and speech target resolution; it no longer downloads interpreters. `TENGEN_SKIP_VENDOR` has no effect.
- During packaging, `prepare-pack.js` refuses to register `speech-models` / `vendor` resources, and the electron-builder `afterPack` hook checks the real output: neither directory may exist, and Sherpa may only appear in a speech-enabled Windows x64 package.

### Development toggles

| Variable | Description |
| --- | --- |
| `TENGEN_SHOW_UI_THEME` | `true` reveals the "UI theme" section in appearance settings |

### Auto-update

| Variable | Description |
| --- | --- |
| `TENGEN_UPDATE_PROVIDER` | `github` for official releases, `generic` for your own feed |
| `TENGEN_UPDATE_URL` | For `generic`: R2, self-hosted object storage, or any static HTTP/CDN root |
| `TENGEN_UPDATE_GITHUB_OWNER` · `TENGEN_UPDATE_GITHUB_REPO` | Repository coordinates for GitHub updates and the in-app releases link. Actions uses the current repository by default. |
| `TENGEN_R2_BUCKET` · `TENGEN_R2_PREFIX` | R2 upload target, used only by `publish:updates:r2` |

The update source is build configuration; switching providers requires no client code changes. A macOS ad-hoc build has no automatic update configuration. Its **View releases** action opens the build repository's GitHub Releases page.
An existing Windows install that still points upstream needs a manual install of a stable package from the fork before it can receive fork updates. Platform details: [macOS](./macos-auto-update.md), [Windows](./windows-auto-update.md).

### Observability

| Variable | Description |
| --- | --- |
| `TENGEN_MAIN_SOURCEMAP` | Emit a main-process source map for local stack debugging without uploading |
| `TENGEN_TRACING` | Set to `langfuse` to trace agent / LLM / tool calls end to end |
| `TENGEN_TRACING_TRACE_NAME` · `LANGFUSE_PUBLIC_KEY` · `LANGFUSE_BASE_URL` | Langfuse configuration |
| `LANGFUSE_TRACING_ENVIRONMENT` · `LANGFUSE_RELEASE` · `OTEL_SERVICE_NAME` | Optional metadata |

---

## Secrets

**Never put these in any `.env` file.** Inject them through the shell environment or CI secrets:

- **Cloudflare R2 upload credentials**: `TENGEN_R2_ACCOUNT_ID`, `TENGEN_R2_ACCESS_KEY_ID`, `TENGEN_R2_SECRET_ACCESS_KEY`
- **macOS signing and notarization**: `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_API_*`
  CI variants: `MACOS_CERTIFICATE_P12_BASE64`, `MACOS_CERTIFICATE_PASSWORD`, `APPLE_API_KEY_P8_BASE64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`
  Developer ID signing and notarization require the applicable credentials; see [Apple code signing](../deploy/apple-code-signing.md).
  With no Apple credentials, explicitly set `TENGEN_MAC_SIGNING_MODE=adhoc` for a manual-install DMG. This mode does not notarize the app and cannot be combined with production-signature requirements or Apple signing credentials.
- **Langfuse**: `LANGFUSE_SECRET_KEY`

`TENGEN_REQUIRE_MAC_SIGNATURE=1` is only used by the macOS CI artifact verification step; it is not client configuration.

---

## CI

`.github/workflows/desktop-release.yml` resolves build configuration in the `prepare` job, which uses the `desktop-production` Environment. Precedence:

1. **Actions → desktop-release → Run workflow form** (`workflow_dispatch` only; `default` / empty means no override)
2. **Environment / repository Variables** (when the job sets `environment: desktop-production`, Environment values overlay same-named repository variables)
3. Built-in defaults: `TENGEN_RELEASE_TARGET=github` publishes to GitHub Releases

The `TENGEN_OPEN_MARKETPLACE_REPOSITORY` Variable declares the built-in GitHub source, optionally overridden by the
`marketplace_repository` input on manual runs. If neither is configured, no GitHub source is bundled.
To include the official source in a distribution, set the Variable to
`https://github.com/tengen-agent/tengen-marketplace`; no code changes are needed.

**A fork with no `TENGEN_CLIENT_BUILD_PROFILE` repository variable uses `desktop-only`.** Windows can ship stable releases; macOS builds are ad-hoc packages for manual installation. Linux installers and mobile application builds are paused. Set the repository variable to `full` to restore all platforms.
Stable GitHub builds use the current repository for updates. Release configuration can still be set in Settings → Environments → `desktop-production` → Environment variables (credentials stay in Environment secrets):

```
TENGEN_RELEASE_TARGET = github
TENGEN_UPDATE_PROVIDER = github
```

Optional: `TENGEN_UPDATE_URL_TEST` / `TENGEN_R2_PREFIX_TEST` (and `_STABLE`). Choosing channel `test` on a manual run prefers those; otherwise a trailing `stable` / `test` / `beta` / `prod` / `production` segment is rewritten.

The form can override the tenant, speech input, publish target, and channel. **Do not type R2 keys, certificates, or DSNs into the form** — those stay in Secrets.

A `v*` tag on `main` matching the Desktop version (tags not on `main` are skipped automatically), or a manual run that resolves to channel `stable` or `test`, enters the release path. By default it builds Windows (x64/ARM64) and macOS (ARM64/x64, ad-hoc) in parallel, uploading each architecture's installers to the GitHub Release as soon as it finishes. To verify builds without publishing, enable `artifacts_only`: it uploads only Actions Artifacts regardless of the repository's default channel. To publish only the two ad-hoc DMGs to a separate, non-Latest GitHub pre-release with no updater metadata, instead enable `publish_macos_adhoc`. Leave `channel` at `default` when enabling either switch.

The release matrix starts after the quality job passes. A macOS ad-hoc build verifies the app signature and architecture from the final DMG; official macOS signing and notarization requirements are unchanged. The form appears after the workflow exists on the default branch. See the [release workflow guide](./release-ci.md).
