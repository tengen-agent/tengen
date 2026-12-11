# Tengen 数据目录迁移、引导指针与便携路径架构说明

## 背景

Tengen 默认将数据目录落在 `~/.tengen`。在 Windows 等系统盘空间有限的环境中，用户需要在初次安装或日常使用后将整个数据目录（含托管运行时、会话、知识库、模型缓存、Electron `userData` 与自动更新缓存）迁至其他分区。

## 关键决策与不变量

### 1. 跨进程引导指针与解析优先级

引导指针文件位于各平台标准用户配置目录（与 Go `os.UserConfigDir()` 对齐）：
- Windows: `%APPDATA%\Tengen\home-pointer.json`
- macOS: `~/Library/Application Support/Tengen/home-pointer.json`
- Linux: `${XDG_CONFIG_HOME:-~/.config}/Tengen/home-pointer.json`

统一解析优先级（TS `@tengen/action-rpc`、Go `cli-launcher`、`windows-launcher`、`im-gateway` 全部遵守）：
1. `TENGEN_HOME` 环境变量（最高优先级）
2. `TENGEN_CONFIG_DIR` 环境变量（显式跳过 `home-pointer.json`，保护 `bun dev` 的 `.tengen-dev` 与 E2E `.tengen-e2e` 环境隔离）
3. `home-pointer.json` 中的 `tengenHome`
4. 默认 `~/.tengen`

### 2. 两阶段主进程启动与正式版 `userData` 自动迁移

- 主进程打包入口切换为 `apps/desktop/src/main/entry.ts`（零业务 store 静态导入），在加载 `main.ts` 与获取 `app.requestSingleInstanceLock()` 之前依次完成：
  1. 解析并写入 `process.env.TENGEN_HOME`；
  2. 检查并执行 `pending-migration.json` 冷迁移；
  3. 正式版 GUI 自动将旧系统 `userData` 核心状态（必含 `Local State`、`Local Storage`、`IndexedDB`、`Session Storage`、`Network`、`Preferences`、`window-placement.json`、`downloads`、`Partitions`，跳过可重建大缓存）迁入 `<TengenHome>/electron-user-data`，并调用 `app.setPath("userData", ...)`。
- **Windows `%APPDATA%\Tengen` 重叠保护不变量**：旧版 Electron `userData` 与引导指针位于同一目录。自动迁移不删除旧目录，而是以 `preserveBootstrapFiles: true` 登记到 `legacyCleanupItems`；用户在设置页手动清理时按子项删除并硬编码跳过 `home-pointer.json` 与 `pending-migration.json`。

### 3. 更新缓存与 Windows 更新仓库可配

- `apps/desktop/src/main/bootstrap/updater-cache-config.ts` 通过自定义 `AppAdapter` 为 `electron-updater` 注入可配置的 `baseCachePath`，默认在自定义 `TENGEN_HOME` 下跟随 `<TengenHome>/updates/cache`。
- Windows Inno 后台更新版本仓库（`inno-windows-update.ts` 与 `native/windows-launcher/main.go`）跟随 `<TengenHome>/updates/store`（缺失时兼容回退 `%LOCALAPPDATA%\Tengen`）。
- `apps/desktop/build/installer.iss` 的 `SeedUpdaterDifferentialCache()` 优先使用 `/TENGENUPDATECACHEDIR` 写入差分更新种子。

### 4. `$TENGEN_HOME` 便携路径契约

`@tengen/action-rpc` 提供 `toPortableTengenPath` / `fromPortableTengenPath` / `rewriteLegacyHomePathToPortable`：
- 位于 `TENGEN_HOME` 内部的路径落盘编码为 `$TENGEN_HOME/<posix/rel>`，外部本地路径与 `ssh://` URI 原样保留；
- 纯派生字段（默认 `workspacePath`、`plugins-manifest.json` 的 `rootPath`）不再冗余落盘绝对路径；
- 内存与 IPC 契约保持标准绝对路径不变，读盘完全兼容历史绝对路径；
- `agent/sessions/--<encoded-cwd>--` 对托管目录内 `cwd` 优先使用便携分片名，并在旧分片存在时自动兼容回退；
- 例外边界：Python `venv`、用户手写 `agent/mcp.json` 旧路径引用在迁移报告中提示，第三方 `plugin-data` 原样搬移不篡改。

### 5. 冷迁移与设置页后置清理

- 迁移发起时**绝不自动删除原目录**，仅复制（跳过大缓存）→ 便携路径升级与校验 → 原子切换 `home-pointer.json` → 将旧目录记入 `legacyCleanupItems`；
- 切指针前任何失败均自动回滚 staging 与 `pending-migration.json`，原目录零改动；
- 迁移重启后用户在「设置 → 存储」验收无误后，按白名单 ID 手动清理或忽略旧目录残留。
