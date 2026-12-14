# Orca 多 Agent 编排、记忆与 Antigravity 对照

> 2026-12-13 · 设计草案。核对 Orca `ae925abcce8acfc9d99b4572241e97d6f5caff4f` 与 PI Desktop `82e960f`（v0.1.70）。目标是查清 Desktop 的 agy 额度和委派差异，给出能各自验收的改造方案。

## 1. PI Desktop 现状与接入点

```text
设置页 → agyUsage IPC → loadAgyUsage → agy --version → agy usage --json
Pi 会话启动 → 加载 desktop-agy 扩展、ACP 审批桥与 agent profile
子代理调用 → 路由钩子 → agy ACP → pi-subagents 原生 Pi 回退
主会话 → OrchestratorMachine → 规划、执行、复核轮次
Pi 会话启动与结束 → memorySessionEnv / agent_end → 记忆插件 / Markdown 摘要
```

| 链路 | 当前事实 | 涉及文件与契约 |
|---|---|---|
| 额度 | 用户点击才查询。每次重查版本，版本门槛为 1.5.22。版本和查询超时分别为 5 秒、15 秒。并发合并，同步结果未跨请求缓存。设置页刷新时清空上一次读数。 | `src/main/pi/agy-usage.ts:8`（`MINIMUM_VERSION`）、`:40`（`execAgy`）、`:50`（`supportedVersion`）、`:88`（`queryUsage`）、`:93,98`（5s/15s）、`:116`（`loadAgyUsage`），`src/main/index.ts:438`，`src/shared/agy-usage.ts`，`src/renderer/pi/AgyUsageSetting.tsx:36-39`（刷新即 `setResult(undefined)`），`R-collab-07` |
| 委派 | 开关和审批桥在 RPC 会话启动时决定是否注入扩展。钩子只改写未点名的顶层单任务，工作流、管理动作、计划模式及点名调用按原路径处理。开关保存链路未见对既有会话重新装载扩展。 | `src/main/pi/backend.ts:470`（读 `agyOptions`）、`:483-487`（注入 env 与审批桥），`src/main/index.ts:211,859`，`src/renderer/pi/AgySubagentSetting.tsx:18,30`，`extensions/desktop-agy/index.mjs:39`（`tool_call` 钩子）、`:45-48`（workflow/管理动作、点名、plan 早退），`R-collab-03` |
| 执行与回退 | runner 通过 `agy acp` 创建独立会话，向 ACP 传任务文本和工作目录。生成的 profile 关闭项目、全局和技能继承。现有 workflow 在 agy 返回失败且没有停止或中断标志时可自动重试到 Pi。 | `src/main/pi/agy-service.ts:35`（profile 内容）、`:46-48`（三项 `inherit*: false`）、`:61`（`ensureAgyProfile`）、`:78`（`detectAgy`），`extensions/desktop-agy/acp-runner.cjs:214-221`（`initialize` → `session/new` → `session/prompt`），`extensions/desktop-agy/fallback-workflow.js:32`（回退判定），`R-subagent-01/02` |
| 编排 | Desktop 的规划者、执行者和复核者在同一 Pi 会话轮换。`pi-subagents` 提供多子代理并行、工作流和回执。`session_handoff` 用于跨既有会话投递。 | `src/main/pi/orchestrator.ts:26`，`src/main/pi/backend.ts:1701`，`src/main/pi/builtin-packages.ts`，`R-collab-01/05` |
| 记忆 | 启动按项目 cwd 注入记忆作用域，`desktop-memory` 在 `agent_end` 后生成日摘要。旧 `pi-memory` 项目根位于 cwd 下，scoped memory 的项目键由绝对路径计算。不同 worktree 的记忆范围需要核实，外部 runner 更不能依赖 Pi 的插件注入。 | `src/main/pi/memory-bridge.ts:71`（`usesScopedMemory`）、`:117`（`memorySessionEnv`），`src/main/pi/backend.ts:447-454`（按 `input.cwd` 注入），`extensions/desktop-memory/index.mjs:144`（`agent_end`） |

### agy 使用少的取证

- 本机 `agySubagents=true`，CLI 版本为 `1.5.30`。这证实了偏好与终端 PATH，仍需在 Desktop 启动的进程里分别验证扩展装载、审批桥与 ACP 登录状态。
- 直接注册当前 `tool_call` 钩子并用合成输入触发。`{task}` 会改写为 agy workflow。相同任务加 `agent: 'worker'`、`'delegate'` 或 `'code-reviewer'` 均不改写，workflow 和管理动作也原样通过。
- 已安装的 `pi-subagents` 0.79.3 在 `src/extension/tool-description.ts:23` 写明「One child: {agent,task}」，`src/extension/public-execution.ts:253-255` 校验单调用的 agent 名必须为非空字符串，`:216` 对 `action='single'` 直接报错并要求改传 `{ agent, task }`。Desktop 的隐式改写入口依赖模型偏离常规调用形态。
- 本机 12 月可解析会话抽样，按 tool-call ID 去重后有 41 条 `subagent` 调用。25 条点名专用角色，2 条点名 `worker` 或 `delegate`，2 条工作流，12 条管理操作，0 条有效隐式单任务。样本混合本机多类会话，跳过了 10 个超过 60 MiB 的文件。它验证了常见输入形态，无法衡量真实 agy 启动率、ACP 失败率或工作流内部派发。
- 两种额度参数在本机（`agy --version` = 1.5.30）均以退出码 0 返回 `SUCCESS`、`command=usage` 和 2 个组。`--json` 单次约 10.24 秒，`--output-format json` 单次约 8.40 秒。账户数据未记录。两次采样无法区分网络波动与参数影响，也无法推断 ACP 会话可用性。调研子代理另在 1.5.23 上实测约 6 秒冷启动，版本与环境不同，不与本机数字并列比较。

## 2. Orca 源码对照

| 主题 | Orca 的做法 | 对 Desktop 的适配判断 |
|---|---|---|
| 多代理 | `Run` 提供持久化命名空间与协调者收件箱。`Task` 有依赖，`Dispatch` 表示一次尝试。协调者通过 `worker-start` 选择 agent 和工作区，支持的组合还能选择模型与思考档。Orca 按 agent 和运行宿主能力启动结构化聊天或终端。报告、提问和停止事件可以唤醒协调者。`worker_done` 关联 `taskId` 与 `dispatchId`，decision gate 能阻塞任务。SQLite 保存运行、消息、投递、回执和 worker 归属。 | 沿用 `pi-subagents` 管理并行 worker。将来若做跨会话可恢复编排，先给同一任务的派发与完成记录稳定 ID，并区分取消、未知退出和已确认完成。现有 `OrchestratorMachine` 可以继续负责同会话轮次。 |
| Bot 记忆 | Bot home 中有 `SOUL.md`、`MEMORY.md` 和 `memory/<topic>.md`。`botSessionPreamble` 只为 Bot home 会话构造上下文。普通 worker 的派发前缀提供身份、任务、回报契约与工作区提示。Bot 记忆变化与归属另有记录。部分队友分享场景可以访问同一 Bot home，仍受分享范围约束。 | 区分 Bot 记忆、项目知识和运行记录。公开源码与文档范围内没有发现自动注入给普通 worker 的通用共享 KV。第三方 `orca-project-brain` 通过首条宿主提示与 MCP 工具加项目层，README 明确列出后续消息和远程工作区限制。两个实证反面：把记忆定位为「notes, not instructions」会让 owner 规则在长会话中被弱化（Orca #49799）；跨 Bot 共享用户画像至今是 open 需求（#47596），所以「共享」需要 Desktop 自己补这一层，而不是抄 Orca 现状。 |
| agy 额度源 | 1.5.22+ 运行本机 `agy usage --output-format json`，解析 `command.data.groups[].buckets[]`。官方文档同时列出 `--json` 与 `--output-format`，两个参数属于同一额度接口。Orca 旧版路径可走 print-mode `/usage`，带来误启动模型回合和浏览器登录的已记录风险。 | 保留 Desktop 已有的 `agy usage --json` 与 1.5.22 门槛。改动集中在解析和展示，凭据管理留给 CLI。 |
| agy 读数策略 | Orca 的查询超时为 30 秒。解析时滤掉 `disabled`，支持从输出里识别 JSON 信封，忽略零值重置时间。后台刷新按观看状态启停，使用退避、版本探测缓存和历史。它也有针对其他账号、主机及凭据状态的专门分支。 | 先补解析与失败体验。超时调整、版本探测优化和自动刷新分别用 Desktop 自己的时延与需求证据来决定。Orca #66131 报告过凭据预检令新统一登录态误报未登录。 |

外部来源见第 6 节。Orca #60466 还记录了 worker 结束时没有发送完成回执的情形。用进程结束推断任务成功会遗漏这类状态，Desktop 的新路由需要能展示实际执行者与回退结果。Orca 用 `mutation_receipts`（caller_fingerprint + request_id + payload_hash）与 `consumer_generation` fencing 保证派发幂等与完成归属（`create-core-tables-sql.ts`）；若后续做可恢复编排，这套底座值得参考，但不在额度与委派两个方案内。

### 合规对照（Orca 的两个 PR 值得记住）

Orca 的时间线很清楚：#50137（2026-11-26 合并）**整体移除**额度读取，理由是「Google 只支持外部应用通过 ACP 与 agy 交互」，并提到无头 `agy -p` 或在 ACP 之外读额度可能导致账号被标记；#54408（2026-12-01 合并，标题即 enable usage tracking by default）在 Antigravity 更新 ToS 并确认「unmodified `agy -p "/usage"` with structured output」受支持后恢复，用一次性 `_antigravityStatusBarDefaultRestored` 标记把被 #50137 剥掉的状态栏项补回并默认开启；#65348（2026-12-12 合并）再把 1.5.22+ 的取数从 print mode 换成 `agy usage` 子命令。我们只调官方 `agy usage --json`，处在最稳的一侧，印证 R-collab-03/07「不调内部 API」边界值得守。反面参考：print mode 在静默认证失败时会回退到交互式 OAuth 并弹出浏览器登录页（#65348 记录的 agy 自身行为）；`--print-timeout` 属于 print-mode 参数，1.5.22+ 的 `agy usage` 路径不再使用（#55098 提议按版本分流，具体退出码本轮未核实）；旧版曾把 /usage 当模型 prompt 跑掉一次轮次。这些我们均未触及，未来若改参数需重新验证。

条款原文比 Orca 的转述更权威，直接约束边界：禁止「using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software… outside the official Antigravity runtime」，也禁止「modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend」；但明确允许「running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode」。据此：现有 ACP 包装在允许一侧；`~/.pi/agent/antigravity-accounts.json` 里的 access/refresh 凭据**不得**用于查额度或驱动会话；不探本地 language server 端点（社区取法走 CSRF 保护的 `GetUserStatus`；调研子代理转述 CodexBar 已删除直读 token 与探端点两条路，本轮未复核其提交）。

## 3. 方案一：修正额度显示并保留手动查询

### 候选

| 方向 | 改动面与取舍 |
|---|---|
| 只替换参数 | 改一处参数。本机与官方文档都显示两者能走通同一接口，解决不了误显示和刷新丢读数。 |
| 保留原版 CLI，完善解析与界面 | 改 `agy-usage.ts`、`AgyUsageSetting.tsx` 和相应测试。覆盖现有用户看得见的问题，保持 IPC 返回结构可兼容。推荐。 |
| 移植完整状态栏轮询与账号历史 | 涉及窗口订阅、账号生命周期与持久化，投入更大。若日后明确需要常驻状态栏，再单独评估。 |

### 最小可验证切片

1. 扩充 `tests/agy-usage.test.ts` 的假 CLI fixture。在同一组放实际用尽的 bucket 与 `disabled: true` 的 bucket，验证后者不进可用额度条。补无重置时间、混杂输出、空组、无效 fraction 与假模型回包的场景。fixture 用真实 schema 的 bucket `id`（如 `gemini-weekly`、`3p-5h`）与 `window`，并覆盖 `remaining_fraction: 1` 且 `reset_time` 为 1970 纪元的未使用桶。
2. 在 `queryUsage` 提取有边界的响应解析。优先接受完整 JSON。只有经过 `SUCCESS`、`command.name === 'usage'` 和组结构验证的 JSON 行可作为兼容输入。对有歧义的多个候选拒绝，错误改为结构化状态。沿用 `[0,1]` 校验和未知窗口标签。键用 bucket 的 `id` 与 `window`，不用 group 显示名（显示名可改，且无权威的模型归属 ID）。0% 本身是有效读数。`reset_time` 缺失或为 1970 纪元时显示为空；其余有效时间戳照常展示，现有 `parseBucket` 已按 `Date.parse > 0` 过滤，可沿用。CodexBar #5144 的维护者确认的是个案：仅凭 0% 用量无法判定某条 reset 是否为占位值，不构成「0% → reset 不可信」的通用规则，措辞已按此校准。官方未发布 `usage --json` 字段文档，解析须按实测 schema 宽容失败：未知字段忽略、缺字段降级为结构化状态而不是抛错。
3. `AgyUsageSetting.tsx` 分离刷新状态、最后成功读数与本次错误。点击刷新时保留上一条结果。超时或临时失败后，把结果标明为「上次查询记录，当前额度未知」，并展示原查询时间。检测到退出登录、CLI 缺失或组件重新挂载时清除记录。额度响应**不提供可确认的账号身份**（官方报告不确立账号，多账号下可能读到另一个账号），UI 标注本次读数来自「上次查询时的登录账号」而非当前账号；不据此做任何委派或路由决策。缓存限组件生命周期，IPC 无需扩字段。
4. 通过 `tests/agy-usage.browser.cjs` 验证查询、刷新、失败后旧读数标记和退出登录清空。在 macOS、Windows 对照官方 CLI，重复采样了解超时分布。仅在证据支持时调整 15 秒查询时限。后续若证实重复版本探测有成本，按可验证的二进制身份缓存版本，换二进制即失效。额度结果不参与委派决策。
5. 补齐登录态区分。官方文档写明用 Gemini API key 登录时 `agy usage` 不可用；#65348 记录 1.5.22+ 上被服务端吊销的 token 与未登录打印同样的提示，无法从输出区分；#66131 记录原生 Windows + agy 1.5.30（本机同版本）统一登录态下额度缺失且被报成未登录。现有 `missing/unsupported/signed-out/timeout/empty/failed` 会把这些情形混为一谈，需在 `src/shared/agy-usage.ts` 增加可区分状态或说明文案，并在设置页给出可执行提示（如「请用 Google 账号登录后查询」）。无法从 CLI 输出可靠区分时，如实标为「无法确认登录方式」，不猜。

## 4. 方案二：让 agy 成为可选择的委派后端

### 候选

| 方向 | 改动面与取舍 |
|---|---|
| 继续使用空 agent，通过提示词推动 | 实现成本低，仍与现有具名调用指引冲突，也无法为自动选择提供可见回执。 |
| 命名入口 `agy-preferred`，再验证有限自动选择 | 让工具调用符合现有具名契约。保有 ACP 审批和 Pi 回退，专用角色、明确点名与用户自定义 profile 在原路径执行。推荐。 |
| 全部把 `worker` 或 `delegate` 改道 | 本机样本中只覆盖 2 条额外入口。两者在当前插件都具有自己的工具定义，名字也可能来自用户明确指定。自动替换会改变工具约束和角色语义。 |
| 同名遮蔽或 aliases 做名字路由（调研子代理建议） | 用自定义 agent 文件遮蔽 `worker`/`delegate`，或用 `aliases` 指向 `agy-headless`，并让 `tool_call` 钩子对指定 agent 名也改写。遮蔽是 wholesale 替换（连工具定义一起换），aliases 压不过 canonical 名；`AGENTS.md`「可派一次 `code-reviewer` 子代理找问题」说明点名常来自项目指令，劫持会改变用户明确指定的执行者。不作首选，仅在能区分用户指定与模型默认、且有独立项目级开关时再评估。 |

### 先实现显式入口与诊断

```text
用户指定 agy / 模型采用明确的 agy 优先策略
     → subagent({ agent: 'agy-preferred', task })
     → Desktop 判定开关、会话注入、访问模式、请求字段
     → 现有 fallback-workflow → agy ACP 审批桥
     → agy 成功 / 确认尚未执行的启动失败回退 / 待用户判断
```

- 在 `extensions/desktop-agy/index.mjs` 复用现有改写与工作流，拟用 `agy-preferred` 作为具名入口。上游机制已明确三点：`advertise` 默认关闭，目录按名字排序且受预算限制（≤16 个、≤12,288 字节、单条描述 ≤512 字节），新入口会占额度并可能挤掉其他 agent；`aliases` 压不过已存在的 canonical 名；`event.input` 可就地改写且**改写后不再重新校验**。因此入口要靠 `advertise` 或自定义工具描述（`subagent-tool-description.md`，项目配置目录优先于 `~/.pi/agent/`，安全提示始终保留）才会被模型看见；入口不存在时拿不到上游「valid choices」报错，需 Desktop 自己给可见拒绝。直接点名现有 `agy-headless` 会执行该 profile，可作为 ACP 冒烟对照组。对 `agy-preferred` 验证同名用户 profile 的冲突处理，并先验证关闭开关、plan、包缺失时的可见性与拒绝行为。
- `backend.ts`、`AgySubagentSetting.tsx` 区分开关已保存、当前会话已装载、CLI 可见和 ACP 执行结果。第一版显示新会话或安全重连后生效，沿用现有生命周期，不中断运行中任务。开关关闭、计划模式、桥不可用、管理动作与复杂 workflow 不自动派发 ACP。请求有模型、输出或隔离约束时先逐项验证适用性，无法保真则保留 Pi 或给出可见的拒绝理由。
- `fallback-workflow.js` 与 `acp-runner.cjs` 把失败按阶段分类。现状与缺口：runner 失败时把含 `phase` 的 JSON 写到 **stderr 诊断流**，workflow 侧只看 `attempt.ok/stopped/interrupted`，既不读这个字段，也无法把诊断行关联到本次尝试；**`sessionId` 不能当发送边界**——它在 `session/new` 就已建立，早于 `session/prompt` 写入，两者之间退出会被误判为已发送。新入口需要一条明确的回执通道：runner 在把 `session/prompt` 请求写入 stdin **之前**记录发送边界，结束时在 stdout 输出一条机器可读回执（建议 JSON：`attemptId`、`promptSent`、`phase`、`exitCode`、`treeClean`），workflow 把它关联到当前尝试。判定规则：自动回退仅限「回执存在且可关联本次尝试 + `promptSent:false` + 结构化失败退出 + `treeClean:true` + 无停止/取消信号」，且只回退一次。**退出码数值不参与授权**：当前 runner 唯一的 `process.exit(0)` 在 `session/prompt` 完成之后（L221 → L229/230），发送前失败一律走 `finish(EXIT.*)` 退出 10–13（L24、L104、L120、L165、L200、L208），因此「`promptSent:false` + exit 0」互斥、会让回退永不可达；授权只来自回执字段。「结构化失败退出」指 runner 自行写出回执后退出；被信号杀死或未知崩溃（无回执）按缺失处理。回执缺失、字段无效或无法关联一律按未知处理，交还用户；`treeClean` 与退出分开确认，宽限期内收到取消等清理未确认的情形不授权回退。发送前超时（exit 13、`sessionId` 为空、回执 `promptSent:false`）与发送前启动失败同等对待：清理已确认且无用户停止/取消时允许恰一次回退，清理未确认则交还用户。不把 `sessionId` 或 stderr 诊断当作回退授权。**agy headless 下拿不到的审批是 soft-deny：运行继续、退出码 0**（官方文档，调研子代理摘录），所以 exit 0 既不能当成功，也不能当可安全重跑（可能已有部分副作用）；ACP 模式下审批会暂停回合等用户决定，这类暂停不计入失败。范围对齐：R-collab-03 现有回退四类适用于隐式入口，其契约不变；新入口按上述规则收紧，先更新需求与当前把 prompt 失败、超时默认重跑的测试预期，避免将旧回退语义扩大到新流量。上游原则可作修订依据：外部 CLI agent 是「deliberate execution modes, not implicit recovery paths for a failed native `subagent` workflow」，且 capabilities 列表只做 PATH/X_OK 被动探测，不证明已认证或可启动。
- 子代理卡沿用现有日志投影。增加结构化尝试结果字段或事件，最少包含请求策略、实际后端、失败阶段与回退原因枚举。统计 `eligible/attempted/succeeded/fallback`，不记录任务文本、路径、凭据和配额。这样可以区分模型没选、扩展没装载、ACP 登录或权限失败。无真实运行记录之前，以入口覆盖和成功率作为验收对象，绝对使用次数用于观察。

### 再实现有限的自动推荐

- 以 `desktop-codemode-nudge` 的 `before_agent_start` 为接入参考，让工具说明只在开关启用且入口可用时列出 agy 的适用场景。首批演练选用户未指定执行者的独立分析任务，例如对照两份文档或总结已有测试日志。工具层继续检查项目范围与访问模式。专项 reviewer 和显式选择的 profile 保留原调度。若以后要自动替换具名 worker，需先能区分用户指定与模型默认，并增加独立的项目级开关。
- 验收先跑 `tests/agy-routing.test.ts`、`tests/agy-fallback-e2e.test.ts`、`tests/agy-acp-runner.test.ts`、`tests/agy-settings.browser.cjs` 及现有面板转录、权限和取消用例。通过真实 Pi RPC 加 fake ACP 覆盖开关两态、明确指定角色、计划模式、工具不存在、异常退出与重新连接。回退验收必须可证伪，正反两侧都要有：**正例**——fake ACP 在发送前失败（spawn ENOENT 或 `session/new` 报错），runner 写出可关联本次尝试的回执（`promptSent:false`、`treeClean:true`、结构化失败退出），断言恰好一次 Pi 回退（`runs.run('pi', …)` 计数 = 1）且 agy 尝试标为失败并带 `phase`；发送前超时（exit 13、`sessionId` 为空）同样断言恰一次回退。**反例**——分别构造已建 `sessionId` 但尚未发送 prompt、发送后失败、回执缺失、回执字段无效或无法关联本次尝试、清理未确认、用户取消六类情形，断言均不自动回退且状态可见。**变异检查**覆盖吞掉回执字段、把发送后伪造为发送前、把未清理伪造为已清理、把正例的 `promptSent` 置 true 四类，用例必须变红。然后用隔离临时项目运行一项真实的只读 agy 任务，对照启动、审批、卡片和结果记录。登录由用户和 CLI 管理。各平台覆盖项与未覆盖项单独记录。现有 R-subagent-01/02 的历史真实冒烟证据（`requirements.md` 记为 `/tmp/agy-smoke-proof/EVIDENCE.md`）已不在磁盘上，不能作为本方案验收依据；隔离演练需重做，证据落到仓库外的稳定路径。
- 额度修订和委派改造各自交付。委派入口与自动推荐随 agy 开关关闭，并在新会话或安全重连后验证恢复 Pi 默认调度。对现有运行的影响以连接代际为界，回退策略新增的失败阶段也要能在旧日志缺字段时展示为未知。

## 5. 编排与共享记忆的接入建议

1. 若要做跨 Agent 项目记忆，先复用 `memory-bridge.ts` 取项目作用域，在 host 侧按明确的项目归属生成一份有大小上限的只读摘要。工单状态及临时产物随 workflow 传递。使用隔离 worktree 时由协调者传可信项目身份，避免以子代理当前目录猜测项目归属。
2. Pi worker 和 agy worker 用同一份显式任务输入，用户可查看发送内容。外部 runner 在 ACP `session/prompt` 中传由用户或协调者批准的最小摘要。记忆项带来源和时间，以参考材料呈现。规则继续走明确的指令边界，项目记忆写入交回协调者，避免并行 worker 互相覆盖。
3. 最小验收用两个同项目的隔离 worktree 与一个无关项目，验证已选事实对两个 worker 一致可见、无关项目无法接收、并行派发不修改源文件。需要跨重启追踪时再为现有 `pi-subagents` 记录补 `taskId`、尝试 ID 与完成回执。先验证丢回执、重启与重复完成，再决定是否需要单独的持久化状态库。

## 6. 来源与未验证范围

- Orca 官方编排文档与固定提交的 [Run/消息表](https://github.com/stablyai/orca/blob/ae925abcce8acfc9d99b4572241e97d6f5caff4f/src/main/runtime/orchestration/db/schema/create-core-tables-sql.ts)、[worker 前缀](https://github.com/stablyai/orca/blob/ae925abcce8acfc9d99b4572241e97d6f5caff4f/src/main/runtime/orchestration/workers/launch/worker-dispatch-preamble.ts)、[编排文档](https://orca.dev/docs/cli/orchestration) 与 [worker 结束未回报 #60466](https://github.com/stablyai/orca/issues/60466)。
- Orca [Bot 前缀与作用域](https://github.com/stablyai/orca/blob/ae925abcce8acfc9d99b4572241e97d6f5caff4f/src/main/bots/bot-preamble.ts)、[记忆变化处理](https://github.com/stablyai/orca/blob/ae925abcce8acfc9d99b4572241e97d6f5caff4f/src/main/bots/bot-turn-memory-update.ts) 和第三方 [Project Brain README](https://github.com/bogusweb/orca-project-brain)。
- Google [Model quotas](https://antigravity.google/docs/cli/commands/usage/) 与 Orca 的 [命令选择](https://github.com/stablyai/orca/blob/ae925abcce8acfc9d99b4572241e97d6f5caff4f/src/main/rate-limits/providers/antigravity/antigravity-usage-command.ts)、[响应解析](https://github.com/stablyai/orca/blob/ae925abcce8acfc9d99b4572241e97d6f5caff4f/src/main/rate-limits/providers/antigravity/antigravity-usage-response.ts)、[按需调度](https://github.com/stablyai/orca/blob/ae925abcce8acfc9d99b4572241e97d6f5caff4f/src/main/rate-limits/service/service-poll-scheduler.ts)、[静默额度查询 PR #65348](https://github.com/stablyai/orca/pull/65348) 与 [统一登录态误报 #66131](https://github.com/stablyai/orca/issues/66131)。
- 合规与额度边界：[Antigravity 条款](https://antigravity.google/terms)、[statusline 文档](https://antigravity.google/docs/cli/statusline/)、[CodexBar antigravity.md](https://github.com/steipete/CodexBar/blob/main/docs/antigravity.md) 与 [#5446](https://github.com/steipete/CodexBar/issues/5446)、[#5144](https://github.com/steipete/CodexBar/issues/5144)，Orca [#50137](https://github.com/stablyai/orca/pull/50137)、[#54408](https://github.com/stablyai/orca/pull/54408)、[#55098](https://github.com/stablyai/orca/issues/55098)、[#49799](https://github.com/stablyai/orca/issues/49799)、[#47596](https://github.com/stablyai/orca/issues/47596)。
- 子代理选择机制：本机 `@wengine-ai/pi-subagents` 0.79.3 的 `src/extension/tool-description.ts`、`src/extension/public-execution.ts` 与 agents 文档（`advertise`/`aliases`/遮蔽），[上游 #2791](https://github.com/nicobailon/pi-subagents/issues/2791)，[Claude Code sub-agents](https://code.claude.com/docs/en/sub-agents.md)，以及 pi 扩展文档 `docs/extensions.md`（`event.input` 改写后不再校验）。
- 未用真实 Orca GUI 复测 Bot 分享、远程 host 或并行恢复。未对 Windows、真实 Desktop ACP 会话与多账号切换重跑本轮验证。关于 Desktop 路由的证据来自现有钩子探针、插件源码和有限的本地样本。自动推荐的选择率需在实现后的正式遥测或隔离演练中验证。另未定位官方所称「quotas on disk」的缓存文件；team/个人额度分组与中转（仅见未文档化的 `agy acp --cloud_code_endpoint`）下的额度表现无官方说明；`agy usage --json` 无正式字段文档，schema 为实测归纳。
