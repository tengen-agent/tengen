# Quickstart

<p align="center"><b>English</b> · <a href="QUICKSTART.zh-CN.md">简体中文</a></p>

Two ways in: install a build, or run the desktop app from this repository.

## Use the app

Installers for macOS, Windows, and Linux:

**→ [tengen.dev/download](https://tengen.dev/download)**

Official installers are published on the website CDN. This repository is the source. After install, the setup wizard walks through model configuration (BYOK) and permissions. Product guides: [docs.tengen.dev](https://docs.tengen.dev).

A source checkout produces the **lite** build: no Tengen login, no subscription, keys stay on your machine. Official installers may be the **full** build. The two shapes are documented in [Build Modes](docs/desktop/build-modes.en.md).

### NixOS

With flakes enabled, run or install the official x86_64 AppImage from the repository root.

```bash
nix run .#tengen          # Run once
nix profile add .#tengen  # Install with a desktop menu entry (Nix 2.30+)
```

On Nix versions before 2.30, install with `nix profile install .#tengen`.

To register `.tengenpkg` files and `tengen://` links system-wide, set `inputs.tengen.url = "github:tengen-agent/tengen/dev";` in your flake and add the package in a NixOS module with access to `inputs`.

```nix
environment.systemPackages = [ inputs.tengen.packages.x86_64-linux.tengen ];
```

For profile updates, update this checkout and run `nix profile upgrade tengen`. For a system installation, update the `tengen` flake input and rebuild NixOS.

## Develop from source

Requires **Bun 1.3+** and **Node.js 24.24.0 LTS**. macOS 13.5+, Windows, and Linux are supported for development.

If you use [mise](https://mise.jdx.dev), run `mise install` in the repository root to get the exact versions pinned in `mise.toml` (Bun, Node, Go, JDK, and XcodeGen on macOS).

```bash
git clone https://github.com/tengen-agent/tengen.git
cd tengen
git checkout dev
bun install
```

### Desktop app

```bash
cd apps/desktop
bun run dev
```

That starts the Vite renderer, the theme dev server, and Electron together. The process uses `~/.tengen-dev`, so your installed-app data in `~/.tengen` is left alone.

| Command | Data root | When to use it |
|---|---|---|
| `bun run dev` | `~/.tengen-dev` | Default sandbox |
| `bun run dev:home` | `~/.tengen` | You want the dev build to read and write real user data |

`bun run dev` **at the repository root** only watches core libraries. It does not launch the app.

### Documentation site

```bash
bun run --cwd apps/docs-site dev
```

Opens on `http://127.0.0.1:4321`. Public docs live in `apps/docs-site/content/docs/`.

### Checks you will actually run

```bash
bun run check:quick        # Biome + architecture guards on changed files
bun run check              # lint + types + guards, before a PR
bun run test:pkg ai        # one package; `bun run test:pkg --list` shows names
```

Do not run bare `bun test`. On Windows it is the wrong runner; use `bun scripts/quality/run-vitest.mjs --run <file>` or `bun run test:pkg`.

Packaging, environment variables, and the lite/full flag: [Build Modes](docs/desktop/build-modes.en.md). Contribution map and PR bar: [CONTRIBUTING.md](CONTRIBUTING.md).
