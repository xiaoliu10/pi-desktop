# 本机 Antigravity（agy）子代理：优先 ACP + 失败回退 Pi

状态：已实现，待真实 agy 冒烟验收｜需求 `R-collab-03`｜分支 `feat/agy-headless-subagent`

## 1. 合规边界（硬约束）

用户 2026-12-02 明示的 Antigravity TOS 四条：不修改 harness/二进制、只用 ACP 或无头 `-p`、不调内部 API、不做账号池。

据此：**只 spawn 原版 `agy acp` 并说标准 ACP**。登录态完全由 CLI 自己管理——Desktop 不跑 `agy acp --login`、不发 ACP `authenticate`、不读取/保存凭据、不改端点。认证失败按「不可用」回退，绝不代替用户授权。

## 2. 实测证据

- `agy -p --output-format stream-json` 可用（复用终端登录态），输出 `init` / `step_update` / `result`。
- `agy acp` 的 `initialize` 正常（ACP v1，能力含 resume/close/load/list），但本机 `session/new` 返回 `-32000 Authentication required`，CLI 日志为静默登录失败。同一时段 `-p` 成功 → ACP 需要一次它自己的登录握手。
- T3 Code（提交 `e846e1f`）对照：日常进程不自动登录；**用户主动点 Sign in** 才另起进程跑 `agy acp --login`（`AntigravityAuth.runSignIn` → driver `codeLogin` 追加 `--login`）。
- 无头 `-p` 不能交互弹确认，未授权工具被自动拒绝；`--mode accept-edits/auto` 受 `trustedWorkspaces` 门控。**因此权限映射走 ACP 的 `session/request_permission`，不用 `-p` 的 mode 冒充 Desktop 分级。**

结论：采用 ACP。真实冒烟需用户自行在终端完成一次 `agy acp --login`；Desktop 永不代跑。

## 3. 架构（全部在 pi-desktop 内，复用现有原语）

1. **执行通道**：随包扩展 `extensions/desktop-agy/acp-runner.cjs`。pi-subagents 以 `runner.type: external-cli` 启动它，任务从 stdin 进入；runner spawn `agy acp`，走 `initialize` → `session/new` → `session/prompt`，把 `session/update` 写 stderr（pi-subagents 全量留存日志），最终答案写 stdout。退出码：10 不可用 / 11 启动失败 / 12 回合失败 / 13 超时。
2. **agent profile**：`agy-service.ensureAgyProfile()` 在 `<agentDir>/agents/agy-headless.md` 安装/自愈；带本厂标记才覆盖，用户同名自建 agent 一律不动。
3. **确定性路由**：`extensions/desktop-agy/index.mjs` 在 `tool_call` 钩子把「开关开 + 未显式指定 agent + 非 plan + 单子代理」的调用改写成随包 workflow；显式点名（含 worker/delegate）、workflow、管理动作一律放行。访问模式按会话 mode 文件现读，支持运行中切换。
4. **回退编排**：`extensions/desktop-agy/fallback-workflow.js` 用 pi-subagents 自己的 `runs.run()`：先 `agy`，`!ok && !stopped && !interrupted` 时再跑原生 Pi agent（默认 `worker`）。回退子代理仍是 pi-subagents 原生 child，审批/隔离/转录/取消语义全部保留——**不用裸 `pi -p` 冒充**。输出前置「【已回退到 Pi 子代理】…原因：…」，面板直接可见。
5. **权限桥**：`AgyApprovalBridge` 起 0700 目录下的 loopback unix socket，令牌校验。runner 把 `session/request_permission` 连会话 mode 文件路径转给主进程；主进程用 `decideAcpPermission()` 裁决，需要用户决定时经 `local-pi:agy-approval` 弹 `AgyApprovalCard`，应答回桥。只选一次性选项；令牌不符/桥不可达/UI 异常/超时一律拒绝。
6. **生命周期**：超时与 SIGTERM/SIGINT 都发 `session/cancel` 再杀子进程；`backend.dispose()` 关桥并清 socket 目录。桥起不来就不注入路由，留在原 Pi 路径，绝不降级成无审批执行。

## 4. 访问模式映射

| 模式 | 裁决 |
|---|---|
| fullAccess | 直接批准 |
| ask | 一律弹桌面审批 |
| autoEdit | 只读类与「工作目录内编辑」放行；执行命令、目录外、无位置写操作要审批 |
| plan | 不路由（写操作在桥侧也拒绝） |

## 5. 验证

- 纯函数 21 项、runner 假 ACP 进程 11 项、路由扩展 7 项、主进程服务 14 项、回退 workflow 9 项、面板日志投影 6 项。
- **面板可见性缺口已补**：external-cli 子代理无 pi 会话文件，原先面板会显示空子会话。新增 `childExternalLogPointer()`（与 `childSessionPointer` 同一包含性/身份/时间校验链）+ `subagentChildTranscript` 的日志投影回退，读纪律一致（受信 async 根、拒符号链接祖先、`O_NOFOLLOW`、fd 身份、8MiB 上限）。反向验证：禁用投影 4 项变红，`cp` 恢复后全绿。
- 真实 Chromium `tests/agy-settings.browser.cjs`：开关默认关/读写对称/未安装提示/保存失败不乐观/审批卡片允许拒绝回桥；反向验证（改成乐观更新）即红，逐字节恢复后绿。
- 全量 2190 passed / 21 skipped / 0 failed；两个 tsconfig typecheck 通过。
- **待补**：真实 agy 冒烟（用户自行 `agy acp --login` 后），验收独立小任务经 agy 完成且面板可见。

## 6. 已知边界

- ACP 事件 schema 由上游定义，runner 防御式解析，未知通知忽略不崩。
- 不改用户全局 `trustedWorkspaces`，不传 `--dangerously-skip-permissions`。
- 上游若改认证行为或权限选项语义，按 R-collab-03 回归触发项重验。
