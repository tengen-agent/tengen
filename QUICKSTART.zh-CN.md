# 快速开始

<p align="center"><a href="QUICKSTART.md">English</a> · <b>简体中文</b></p>

两条路：安装现成构建，或从本仓库跑桌面应用。

## 直接使用

macOS、Windows、Linux 安装包：

**→ [tengen.dev/download](https://tengen.dev/download)**

官方安装包发布在官网 CDN。本仓库提供源码。安装后引导会带你配置模型（BYOK）和权限。产品文档：[docs.tengen.dev](https://docs.tengen.dev)。

从源码检出得到的是 **lite** 构建：无 Tengen 登录、无订阅，密钥留在本机。官方安装包可能是 **full** 构建。两种形态见[构建模式](docs/desktop/build-modes.md)。

### NixOS

启用 flakes 后，可在仓库根目录运行或安装官方 x86_64 AppImage。

```bash
nix run .#tengen          # 临时运行
nix profile add .#tengen  # 安装并添加应用菜单入口（Nix 2.30 及以上）
```

使用 Nix 2.30 之前的版本时，请用 `nix profile install .#tengen` 安装。

要在系统中注册 `.tengenpkg` 文件和 `tengen://` 链接，在 flake 中设置 `inputs.tengen.url = "github:tengen-agent/tengen/dev";`，并在可访问 `inputs` 的 NixOS 模块中添加软件包。

```nix
environment.systemPackages = [ inputs.tengen.packages.x86_64-linux.tengen ];
```

通过 profile 安装后，先更新本地仓库，再运行 `nix profile upgrade tengen`。通过系统配置安装时，更新 `tengen` flake 输入并重建 NixOS。

## 从源码开发

需要 **pnpm 12.29.0** 和 **Node.js 24.24.0 LTS**。开发环境支持 macOS 13.5 及以上、Windows、Linux。

使用 [mise](https://mise.jdx.dev) 的话，在仓库根目录运行 `mise install` 即可装好 `mise.toml` 固定的版本（pnpm、Node、Go、JDK，macOS 上还有 XcodeGen）。

```bash
git clone https://github.com/tengen-agent/tengen.git
cd tengen
git checkout dev
pnpm install --frozen-lockfile
```

### 桌面应用

```bash
cd apps/desktop
pnpm run dev
```

会同时启动 Vite renderer、主题开发服务器和 Electron。数据目录是 `~/.tengen-dev`，不会动已安装应用的 `~/.tengen`。

| 命令 | 数据根 | 什么时候用 |
|---|---|---|
| `pnpm run dev` | `~/.tengen-dev` | 默认沙箱 |
| `pnpm run dev:home` | `~/.tengen` | 希望开发构建读写真实用户数据 |

仓库**根目录**的 `pnpm run dev` 只监视核心库，不会启动应用。

### 在本地打包 CLI

在仓库根目录运行 `pnpm -C apps/cli-host run pack:npm`，生成本地 npm 压缩包，不会发布。独立 CLI 需要 Node.js 24 或更新版本。桌面应用自带匹配的 CLI，无需全局安装。详见 [CLI Host](apps/cli-host/README.md)。

### 文档站

```bash
pnpm -C apps/docs-site run dev
```

默认 `http://127.0.0.1:4321`。公开文档在 `apps/docs-site/content/docs/`。

### 实际会跑的检查

```bash
pnpm run check:quick        # 对改动文件跑 Biome + 架构守卫
pnpm run check              # 开 PR 前：lint + 类型 + 守卫
pnpm run test:pkg ai        # 单包；`pnpm run test:pkg --list` 查看包名
```

请在仓库根目录执行以上检查。所有平台（包括 Windows）统一使用 `node scripts/quality/run-vitest.mjs --run <file>` 或 `pnpm run test:pkg <name>`。

打包、环境变量和 lite/full 开关：[构建模式](docs/desktop/build-modes.md)。贡献地图和 PR 门槛：[CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)。
