# @tengen/ssh-transport

远程项目的 SSH 传输层：主机模型、连接复用、远端命令执行与文件操作。

参见[远程项目支持范围](../../apps/docs-site/content/docs/reference/compatibility.mdx#ssh-远程项目)与 [WSL 复用 POSIX 主机协议](../../docs/adr/wsl-local-posix-host.md)。

## 边界

本包**只**负责「把一条命令或一次文件读写送到远端并把结果带回来」。它不知道项目、
会话、Agent 或 Electron 的存在，也不做任何本地文件 I/O。

## 关键约定

### 项目标识是带 scheme 的 URI

远程项目的 cwd 是 `ssh://<hostId>/<绝对路径>`。Desktop 把 cwd 字符串当作项目与会话的
主键（会话分片目录、活动标签 keying、侧边栏展开集合），用 URI 能让这些地方原样工作，
只有真正做 I/O 的边界才需要 `parseProjectLocation`。

解析不使用 `new URL()`——它会百分号编码路径，同一个远端路径在「用户输入」与「往返
一次之后」会得到两个字符串，主键随之分裂。

### 失败分三类，不许合并

| 错误 | verdict | 含义 |
| --- | --- | --- |
| `SshTransportError` | `unverifiable` | 连接层失败，没拿到任何远端答复 |
| `SshOperationAbortedError` | `unverifiable` | 取消或超时，远端可能已执行完 |
| `SshRemoteCommandError` | `exited` | 远端确实执行了并返回非零 |

把传输故障当成「远端说没有」的后果是具体的：网络抖一下，文件树显示目录为空，Agent
以为文件不存在并重新创建一遍。

`RemoteProjectNotSupportedError` 用于让「静默回退到本地」变成可见崩溃——本机很可能
存在同名路径，本地执行会对着完全不同的仓库给出看起来成功的答案。

### helper 文件读取与取消

`readFile`、`readFileHead`、`readFileRange` 和 `stat` 仅在派发前 helper 不可用时走 `ssh exec`。
派发后若在回执前断连，返回 `SshTransportError`，不重发。取消默认立即结束本地等待，
不表示远端已经停止。持有实际并发槽的宿主使用 `readFile(path, signal, { waitForHelperSettlement: true })`：
派发前取消不发送；派发后等原回执、通道关闭或 60 秒期限。超时返回 `SshOperationAbortedError`
（`reason: "timeout"`，已取消时为 `"aborted"`），不交付迟到内容。宿主可以提前响应调用者取消，
但应等该 Promise 结算后再释放槽位。每条 helper 通道最多容纳 16 项未决受管读取，包括已超时的请求；
只有原回执或断连才释放该配额。满额拒绝新的受管读取，不重发、不关闭共享通道，不占用 PTY 的配额。

`streamFile(path, signal, consume)` 为受管读取逐块交付原始字节，不改变 `readFile` 整文件合同。
普通 SSH / WSL 单次执行 `cat`，消费回调抛错时取消执行器并保留原错。已就绪的 helper 按最多 1 MiB
顺序取段，复用上述未决配额与取消规则；每段必须符合首次报告的文件大小，短读、大小变化或断连均不换通道重读。
分段协议不提供整文件修订，无法仅凭大小检测等长改写。只有 Promise 正常完成才可使用结果，失败时应丢弃已收到的前缀。

首次解析 `~` 的家目录查询和未走 helper 的受管读取各自使用 4 分钟认证时限，超时由执行器终止本地进程并收尾。
超时的家目录查询不缓存，普通文件读取本身不新增超时。
本机执行器启动失败或被信号终止、缺少退出码均为 `SshTransportError`，不能推断远端文件不存在。

### 写入回执

文件写入、创建、改名和删除沿用同一条派发边界。派发前没有可用 helper 时仍可使用普通 SSH；一旦已向 helper 发送，断连返回 `unverifiable`，不自动补发。带修订的编辑也不能改成无条件覆盖。请先核对原目标再决定是否重新操作。

`captureMutationTarget(path, signal)` 用非登录通道记录规范目标以及已有文件或最近目录的设备号与 inode。上层核对目标权限后，将同一连接取得的原快照交给 `commitMutation(snapshot, bytes, revision, signal, revalidate)`；`revision` 是原字节的 SHA-256，新建用 `null`。建目录和写入前同步复核权限，建目录后仍检查原始祖先的身份。冲突沿用 `SshRemoteCommandError` 的 `ECONFLICT`；传输失败不补发。复核与发布之间并非针对任意外部写者的原子 CAS。

### 后台命令与重连

首次连接时，未支持的平台可以记住 helper 不可用。若已建立成功，断线后的失败探测不会永久阻止再次重连；并发调用共享一次尝试。上层 [SSH 任务监督](../runtime-ssh/src/ssh-background-command-host.ts) 只按原任务身份和日志偏移继续读取，丢失停止回执后仅查询，不补发启动或终止。未核实终态不删除任务。普通通道中止不意味着已确认远端进程组退出。

### 命令构造集中在一处

`remote-command.ts` 是整条链路上唯一允许拼接命令字符串的地方。路径来自用户选择的
目录、模型给出的参数和远端目录列表，任何一处漏引号都是一次任意命令执行。

两层引用要分开理解：`buildRemoteScript` 产出交给登录 shell 的脚本，
`buildRemoteCommand` 再把整段脚本作为 `-c` 的单个参数引用一次。

### 用户命令走登录 shell，内部操作不走

`exec()` 用 `$SHELL -l -c`，因为 nvm、pyenv、asdf 只在 `~/.profile` 里改 PATH，
非交互 shell 读不到，远端明明装了 node 却报 `command not found`。

文件读写刻意不走登录 shell：profile 里任何一句 echo 都会混进 stdout，把文件内容污染成
「前面多了一行欢迎语」。读写直接走 `ssh -T` 的 8-bit clean 原始字节流，也因此不需要
base64（GNU 的 `-d` 与 BSD 的 `-D` 不兼容）。

### 传输选系统 OpenSSH

`~/.ssh/config` 的 Include、Match、ProxyJump、ProxyCommand、IdentityAgent、FIDO 安全
密钥、GSSAPI 全部由它原生支持。用户只要 `ssh host` 能连上，Tengen 就能连上。

`StrictHostKeyChecking` 保持 OpenSSH 默认的 `ask`：首次连接和主机密钥变更必须由用户
确认，`no` 会让中间人攻击静默通过，`accept-new` 则跳过首次确认。

## 测试

命令引用、URI 往返和失败分类是本包的核心风险，各有定向测试：

```bash
pnpm --filter @tengen/ssh-transport run test
```

包内 `test` 脚本走仓库统一的 Vitest 入口，变更影响选择也依赖它。

`SshProcessRunner` 是可注入端口，因此以上全部可以在没有 SSH 服务器的情况下验证。
