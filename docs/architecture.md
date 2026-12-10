# Tengen Architecture Overview

Tengen (`tengen-agent/tengen`) is a local-first, cross-platform AI Agent workbench covering Desktop (Electron), CLI (`cli-host`), Mobile (iOS SwiftUI & Android KMP), IM Gateway (Go), SSH Helper (Go), Remote Relay (Cloudflare Worker), and Documentation Site (Next.js).

## Repository Layering

```text
apps/*  (desktop / cli-host / docs-site / mobile / im-gateway / ssh-helper / remote-relay)
                      |
                      v
       coding-agent / runtime-* / capability-* / agent-team
                      |
                      v
                 agent / ai
```

- **`apps/*`**: Deliverable leaf applications; no package may import from `apps/*`.
- **`packages/ai` & `packages/agent`**: Multi-provider LLM protocol layer and core agent execution loop.
- **`packages/coding-agent`**: Coding agent product composition, tools, session lifecycle, and extensions.
- **`packages/runtime-*` & `packages/capability-*`**: Platform runtimes (core, node, desktop, ssh, storage, tools, mcp, knowledge, subagents, telemetry) and capability authorization model.
- **`packages/plugins/`**: Plugin SDK (`@tengen-agent/plugin-sdk`, `@tengen-agent/plugin-vite`, `@tengen-agent/plugin-cli`) and 15 built-in preset plugins (`packages/plugins/presets/*`). External and marketplace plugins live in standalone `tengen-agent/tengen-plugin-*` repositories.
- **`packages/theme-sdk`, `packages/theme-ui`, `packages/ui`**: Design system and shared UI components.

## External Companion Repositories (`tengen-agent`)

| Repository | Role |
| --- | --- |
| `tengen-agent/tengen-sandbox` | Standalone Windows command sandbox binaries built from upstream OpenAI Codex `windows-sandbox-rs` |
| `tengen-agent/tengen-ocr-models` | Offline PP-OCRv5 ONNX model weights & dictionary for local PDF OCR |
| `tengen-agent/tengen-design-templates` | Curated design systems & templates consumed by `tengen-ui-design` |
| `tengen-agent/tengen-marketplace` | Official GitHub ability marketplace index (`gh-pages` `.tengen/marketplace.json`) |
| `tengen-agent/magpie-tengen` | Official Magpie agent integration plugin for Tengen |
| `tengen-agent/tengen-plugin-*` | Standalone external and marketplace plugins publishing immutable `.tengenpkg` GitHub Releases |

## Key Invariants

- **Serv-less Desktop**: Desktop runs entirely locally with BYOK model providers and GitHub-based marketplaces; no proprietary cloud backend is required.
- **Optional Remote Relay**: Mobile remote control connects directly over LAN; cloud relay defaults to empty until configured by the user or a self-hosted `apps/remote-relay` deployment.
- **Mechanical Architecture Guards**: Package boundaries, coding-agent architecture rules, plugin manifests, and runtime contracts are mechanically enforced via `scripts/quality/*`.
