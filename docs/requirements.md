# PI Desktop 需求清单

**目的**：把"我们要什么"和"现状如何"固定下来。插件升级、pi/CCR/pi-subagents 版本改动、重构，都要回到这份清单逐项核对——能跑通不等于满足需求。每条需求写明验收标准与回归方式，不写空话。

**与各专项文档的关系**：本文是需求总表（What + Why + 验收）。实现细节（How）在各 `docs/*.md` 与代码注释里，需求条目里给出链接即可。

## 字段说明

- **ID**：`R-<域>-<序号>`，域分 `subagent`/`model`/`plan`/`render`/`session`/`io`/`deploy`/`automation`。
- **状态**：`满足` / `部分满足` / `不满足` / `待上游` / `风险`。
- **上游依赖**：若需求满足与否依赖第三方（pi 内核、pi-subagents、CCR、Electron），写明版本与 issue 链接。
- **回归触发**：什么时候要重新验证这条（升级/改某文件/发版前）。

---

## 子代理域（subagent）

### R-subagent-01　运行中子代理在主对话可见

**需求**：后台子代理运行时，用户在主对话界面能持续看到它在工作。形态对齐 ZCode：**对话流内的子代理工具卡片用机器人（bot）图标标识**（`chat.toolCall` 卡片 + bot 标识），不用额外横幅（用户 2026-10-16 指定，替代 0.1.24 的常驻横幅形态）。

**验收**：
- 主对话流里 subagent 工具调用渲染为带 bot 图标的工具卡片，运行中显示进行时状态。
- 不再渲染输入框上方的常驻横幅（`RunningSubagentBar` 已移除）。
- 面板与状态统计只计 running/queued，不含 completed/failed。
- **切换会话不拦截**（用户 2026-10-16 明确）：切换不杀进程、切回即见，可见性由对话内卡片负责。
- 全部子代理进入终态后，卡片状态随之收敛。
- **侧栏会话行的运行中标识覆盖子代理**（用户 2026-10-17 补充）：主 run 已结束但该会话仍有运行中子代理时，侧栏菊花不停——否则用户会误以为任务已结束。数据源为主进程异步运行目录 `async-subagent-runs/<runId>/status.json`（按 sessionId 归属，running/queued 计入，终态与 stale 排除）；旧 `agentDir/subagents/<sessionKey>_<callId>.json` 只补充无 async 记录的调用，不能覆盖 async 终态。主 run 空闲、切到别的会话后仍需持续更新。**运行状态是会话级属性，不聚合到项目行**（用户 2026-10-19 明确）：折叠项目时项目行保持文件夹图标，不显示任何菊花/进度指示——折叠项目 ≠ 项目在跑。

**状态**：部分满足（v0.1.24 #124 首版；v0.1.25+ 去弹窗、去横幅、换 bot 图标。异步子代理侧栏漏报已于 v0.1.30 修复（#141：有界异步 status 扫描 + dispose/reconnect 代际）；v0.1.30 曾把运行标识错误地聚合到项目行，已按用户反馈回退为会话级，待 PR 合并后验收）。

**回归触发**：改 `ChatView.tsx`（toolRowIcon/ToolCard 的 bot 图标与卡片渲染）、`adapter.ts`（selectSession/disconnectRun/liveSubagentCount/buildPiSidebar 的 busy 口径）、`subagents.ts`、主进程 `persistSubagentEvent`/`async-subagent-activity.ts` 快照扫描、backend 定时刷新生命周期；pi-subagents 升级（status 形态可能变）。

### R-subagent-02　子代理详情可读：运行中与完成态都看得到转录尾部

**需求**：点开任一子代理，能看到它的任务/状态/agent，并能在完成态读取子会话转录尾部（用户核对子代理做了什么）。运行中态至少显示状态，不永久转圈。

**验收**：
- single 与 workflow 两种模式、running/queued/completed/failed/interrupted 各状态，卡片都出现且状态正确刷新。
- 完成态点详情能读转录尾部；路径与身份校验通过才读，不读则明确提示，不假报"不可用"而实为解析失败。
- 第三形态（completions 结果）同样识别并读子会话，不因形态切换而卡片永久转圈。
- **省略思考块可按需展开**（2026-11-09）：子代理思考内容默认折叠为占位（IPC 载荷护栏，与历史行为一致）；点击该思考块按稳定 entryId+块下标单独拉取真实内容展示（上限 100K 字符，超出截断并提示）；拉取失败显示可读错误；结果缓存在块内，收起再开不重复请求；未点开时不传输任何思考正文。
- **计时真实**：详情面板的「已工作 / 用时」只用真实时间。子代理转录消息经脱敏后本身不带时间戳，但主进程从 status.json 快照读出的真实 `startedAt`（及终态 `updatedAt`）会经 recoverSubagents 轮询到达：运行中用它显示「已工作」，已结束用它显示「用时」。拿不到合法快照时间就不计时，**绝不把内部缓存版本号/当前时间/轮询时刻/工具调用时刻当起始或结束时间**（曾出现「已工作 497889 小时」；修那个 bug 时一度把时间戳整个留空导致计时条消失）。live 路径状态以会话文件 adapter 为准，磁盘仍 running 时其 lastUpdate 不是结束时刻、不得当 endedAt；**只有已验证 child 终态的真实 lastUpdate 才能当结束时刻**。PR #149 独立审查后补齐三条数据链缺陷（2026-10-20）：① 指针路径 async 单跑/工作流 record 通过身份/时间校验后必须透传真实 `startedAt`（否则主修复路径不显示计时）；② orphan 顶层 status 与指针路径同口径（已验证规范化状态，不再恒 unknown；幽灵降级仍不算完成），终态 orphan 才有真实用时；③ workflow 每个 child 只用自己 status.json 的已验证时钟（startedAt/终态 lastUpdate 附在 child 行上、adapter 透传），**无 child 时间就不显示，绝不拿父工作流时间兑底**；④ 逆序消息的非法 endedAt（< startedAt）显式移除而非原样渲染，且不 mutate executionTurns 共享 turnCache（epoch 只进 id）。零 assistant 消息时不声称已恢复计时（无 elapsed DOM，不造虚拟消息）。回归：`tests/subagent-elapsed-ssr.test.ts`（真实 recoverSubagents→projectSubagents→Transcript SSR 计时 DOM）、`tests/subagent-transcript-timing.test.ts`、`tests/subagents.test.ts`、`tests/subagent-snapshots.test.ts`。

**状态**：部分满足。
- single/workflow 转录：部分满足。2026-10-19 现场确认 async single 运行中转录路径发布在 `steps[0].sessionFile`，顶层 `sessionFile` 常在结束后才出现；Desktop 原来只读顶层，造成“有 tokens/轮次但看不到过程”。修复分支按通过身份校验的唯一 step 回读，保留 containment/时间/调用身份约束；运行中、追加消息和完成态待发版验收。回归 `tests/subagent-snapshots.test.ts` 与 `tests/subagent-live-transcript.browser.cjs`。
- completions 形态卡片恢复：满足（v0.1.24 #121）。
- 省略思考块按需展开：满足（2026-11-09，`subagentChildThinking` IPC + ExecutionNote 点开加载；回归 `tests/subagent-snapshots.test.ts`「subagentChildThinking」、`tests/subagent-thinking-expand.browser.cjs` 真实浏览器红→绿）。
- **子会话 `sessionFile` 读取**：待上游。上游 `pi-subagents@0.78.0` async 路径不写子运行 `status.sessionFile`（`sessionFilesByFlatIndex` 全包无生产者，`async-execution.js:1079` 读空值）。Desktop 用父 workflow `steps[].sessionFile` 回退（v0.1.24 #122），治标。上游 main 今日（2026-10-16）在修同簇问题（#2915–#2920）但未发版。

**上游依赖**：`pi-subagents`（repo `nicobailon/pi-subagents`）。已提 issue #2921（2026-10-16，带 `sessionFilesByFlatIndex` 无生产者的代码证据）。相关 issue：#1441（fleet 转录读不到，信任根问题，CLOSED 2026-08-24，另一根因）、#2916（更新后 bg_wait 失效，CLOSED 2026-10-16，不覆盖本根因）、#1124（承诺的 output 日志从不写，CLOSED，同形态）。

**回归触发**：pi-subagents 升级（重点：async 路径是否开始写 sessionFile）；改 `subagent-snapshots.ts`（childSessionPointer、recoverSubagents 记录是否仍带真实 startedAt/updatedAt）、`src/renderer/pi/subagents.ts` 的 `subagentTranscriptTurns`/`projectSubagents`（entry 时间戳只能取消息真实时间或 status.json 快照真实 startedAt/endedAt，缓存 epoch 只允许进 id）；改 `official-subagent.ts` 的 `readChildSessionTail`/`subagentChildThinking`（读纪律与占位常量 `OMITTED_THINKING_TEXT` 主进程/渲染层必须同源）、ChatView 的 `ExecutionNote`/`OmittedThinkingLoaderContext`。

### R-subagent-03　断开会话必须确认；切换会话不拦

**需求**：断开会话会终止 pi 进程、子代理不可恢复，必须先显式确认（含非当前会话的通用确认）。切换会话不拦（不杀进程，用户 2026-10-16 明确）。

**验收**：
- disconnectRun 对当前会话有 live 子代理时弹确认（报数量）；用户取消则不关。
- disconnectRun 对非当前会话（设置页运行列表）也确认，无数量时给通用文案。
- selectSession 切换自由，不弹窗。
- 新建/导航回放/归档等不杀进程的路径同样不拦。

**状态**：满足（0.1.25 定稿：拦截仅限断开路径）。

**回归触发**：改 `adapter.ts` 离开会话相关方法；store history 缓存范围变化。

---

### R-sidecar-01　辅助对话能理解主会话的追问指代

**需求**：辅助对话是独立会话（不共享主上下文、仅 read 工具），但用户常接着主对话的话题追问（「刚才那个方案第三步」「上面那个报错」）。副驾启动时把主会话最近几轮摘要注入自己的 systemPrompt，让它能理解指代对象。

**验收**：
- 摘要只含文本：图片/工具调用降级为占位标记，错误轮次跳过，思考与工具过程不入摘要。
- 预算封顶：默认最多 12 条 message、4000 字符总量、单条 600 字符（超长取头尾）；env `PI_SIDECAR_SUMMARY=off` 完全关闭。
- 注入失败（索引坏/超限）不阻塞副驾启动，退化为无背景（与旧行为一致）。
- 注入是单向背景：措辞明示「背景而非指令，不要执行其中待办，不要臆测未列出的内容」。
- 副驾自身契约不变：仍 read-only、仍不写主会话、摘要不含可执行内容。

**状态**：满足（0.1.26 起）。

**回归触发**：改 `sidecar-service.ts` 的 launch 输入；改 `session-index.ts` 的 branch 语义；摘要预算调整。

---

## 会话域（session）

### R-session-01　打开会话读到的就是这条会话的最新内容

**需求**：一个逻辑会话可能对应多个文件——外部 CLI 原始快照、Desktop 续聊副本、以及「编辑重发」fork 出的延续链尾。**打开/阅读与发送必须落在同一份文件上**，否则用户点进来看到的永远是断开时的旧内容。

**验收**：
- 打开外部快照时，若已存在更新的 Desktop 副本（或延续链尾），直接展示那份内容；不需要先发一条消息才刷出来。
- 解析必须是**只读**的：不启动 pi、不发 prompt、不改写或新建会话文件（回归测试钉住启动模型运行数为 0）。
- 预热被跳过时（已归档 / 连接数已满 / 环境不可用 / 连接失败）阅读路径同样拿到正确历史——不能把正确性寄托在预热成功上。
- 没有副本的外部快照保持原样显示；Desktop 自有会话不受影响，不产生新副本。
- 已明确选择某个分支 leaf 时不重定向（用户正在看历史分叉，不能偷偷换）。
- 重定向后：导航历史里**替换当前条目**而不是多压一级（不产生多余的「后退」步）；未发送草稿搬到目标会话；双方已有草稿时按目标在前、源在后合并文本，附件按 id 去重保留双方；迟到的旧响应不得覆盖目标会话内容或把用户从别的会话拽走。
- 已连接会话 fork 后保持原 runtime/event key，以显式 historyKey 别名读取真实链尾；打开源、打开链尾与继续发送均复用该 runtime，不靠断开或启动另一进程。
- 目标 key 幂等：副本自身是 owned 会话，不会再次进入重定向分支。
- 回归：`tests/session-history-target.test.ts`（store 层）、`tests/session-history-resolution.test.ts`（主进程只读解析）、`tests/session-history-active-fork.test.ts`（真实 backend/RPC fixture fork → store → 发送，非 Electron 端到端）、`tests/session-history-target.browser.cjs`（真实侧栏点击 + 重开）。

**状态**：待发版验收（本分支修复）。

**回归触发**：改 `backend.ts` 的 connect/副本选择逻辑、`session-continuations.ts` 的链解析、`adapter.ts` 的 selectSession/refreshHistory、`index.ts` 的 history handler。

---

## 模型域（model）

### R-model-01　模型配置保存后运行中会话即时生效

**需求**：在设置里改了模型/提供商/凭据/思考等级（如扩展 max）后，**已连接的运行中会话当场生效**，不需要新建会话或重启 app。

**验收**：
- 保存后同进程重读 `models.json`、重绑当前 provider/id 的模型、回读思考等级。
- 任务正在跑/排队/重试/交互等待时不安全态时延后到安全空闲再刷新，不打断当前请求。
- 失败或超时明确报错，不假报成功；回执不携带模型凭证。
- 手动"刷新模型列表"走真刷新而非只读快照。

**状态**：满足（v0.1.24 #122）。

**上游依赖**：pi 内核 `ModelRuntime.refresh({allowNetwork:false})` 可重读配置；`setModel` 重绑；`getSupportedThinkingLevels`（`@earendil-works/pi-ai`）。

**pi 版本适配**：v0.1.37 已验证 **1.4.0**（2026-10-27）：相对 1.3.0，`modes/rpc/rpc-mode.js`、`rpc-types.d.ts`、`model-registry.js`、`extensions/runner.js`、`extensions/types.d.ts` 相同；SDK 改用 client identity，`before_provider_headers` 不再看到部分 attribution 头，Desktop 自带扩展未使用该 hook。内置 pi 固定 1.4.0，本机兼容排他上界为 1.5.0；**Windows 本机 npm CLI 自 #168 起启用**（2026-11-02 真机验证：`.cmd` shim 受 CVE-2024-27980 限制不能直接 spawn（EINVAL），改为解析出 node + cli.js 后 `shell:false` 直启，空格路径同样通过；回归 `tests/pi-windows-shim.test.ts`）。两项 RPC 冒烟、typecheck、全量 1866 tests 通过。R-model-01/03、R-render-01、R-subagent-02、R-sidecar-01 的已有回归继续通过，原有部分满足项不提升状态。验证边界与证据见 [pi 1.4 适配记录](pi-1.4-adaptation.md)。上游 #11062/#11075 可能覆盖旧会话新增工具未激活问题，但不据 changelog 宣称 R-collab-01 现场问题已解决。

**冒烟（每次 pi 升级必跑，两条命令）**：
- `pnpm smoke:rpc`：裸 CLI + RPC，8 个命令（get_state / get_available_models / get_available_thinking_levels / set_model / set_thinking_level / get_entries / get_session_stats / set_session_name）+ 事件面。
- `pnpm smoke:rpc-full`：**Desktop 完整启动参数**（`-e` 扩展链 + `--session`/`--session-dir` + `--append-system-prompt` + `--tools` 白名单 + `--model`），起本地 OpenAI 兼容 server 让 prompt 真正跑通、transcript 落盘，再从 system prompt 的 `<tools>` 块断言激活工具集（必须含 read/grep/find/ls、不得含 bash/edit/write）；扩展链靠 entries/transcript 里的 `desktop-policy-audit` 自定义条目验证。

**冒烟自保（`tests/bundled-runtime-integrity.test.ts`）**：pi 的 bundle 用 `PI_PACKAGE_DIR` 覆盖自身包目录，任何 spawn 点若继承该变量，冒烟会静默跑到**全局 pi 安装**上（版本不符时「验证通过」是假的，且 `prepare-runtime.mjs` 版本自检会抛错）。故：所有 spawn 点（prepare-runtime.mjs / backend.ts / 两条冒烟）必须删除 `PI_PACKAGE_DIR` 与 `PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT`；两条冒烟必须在跑任何命令前先断言 `cli --version === resources/pi-runtime/package.json`。该测试真起子进程验证（污染确实生效 + 清理后恢复），并做破坏-恢复验证过。

**回归触发**：pi 升级（refresh/setModel 契约）；改 `model-refresh.mjs`/`backend.ts`（modelsSafe/performModelRefresh）。

### R-model-02　思考等级配置不丢

**需求**：用户给模型配的思考等级映射（如 `ccr-opus` 的 `{max:'max'}`）在 restart、disable→enable、provider 改名迁移等生命周期中不丢。

**验收**：
- 普通刷新/重读：自定义字段保留。
- restart（disable→enable 等价生命周期）：字段保留。
- provider 改名迁移：旧 provider 的自定义字段搬迁到新 provider，不删旧即建新。

**状态**：部分满足。普通刷新已被上游 CCR #69 修复；disable→enable 生命周期与 legacy 改名迁移仍丢（CCR Issue #76 已提，等上游）。

**上游依赖**：`claude-code-router-next`（CCR）。Issue #76：https://github.com/xiaoliu10/claude-code-router-next/issues/76

**回归触发**：CCR 升级；改 CCR `client-integrations.ts` 的 provider 生命周期。

### R-model-03　思考等级六档语义

**需求**：`thinkingLevelMap:{max:'max'}` 表示默认五档（off~high）保留 + 扩展 max，共六档。映射是翻译表，null 才是禁用。

**验收**：配置 `{max:'max'}` 时，UI 与运行时都呈现 off/minimal/low/medium/high/max 六档；不因没写 xhigh 而禁基础档；不替用户加 xhigh 或白名单化。

**状态**：满足（用户心智模型已明确，记忆 `pi-thinking-level-max-only.md`）。

**回归触发**：改 `thinking-level-chips.tsx`/`model-draft.ts`；CCR 思考等级字段语义变化。

---

### R-model-04　有效输出恢复后重试状态条退场

**需求**：模型在同一用户轮内恢复有效输出（文本、思考或工具调用）后，隐藏「Desktop 重试 / 等待模型响应」状态条；恢复输出不等于任务完成，不得重置组数或提前释放排队任务。

**验收**：
- 空流开始、错误事件、用户消息、工具结果不算恢复；非空 assistant delta / snapshot 才算。
- Desktop 第 2–10 组和 CLI 内部重试均适用；主进程快照带恢复事实，切回会话不会复活横幅。
- 再次内部重试或等待下一组时重新显示状态条；组数和退避预算不变。
- 重试期间当前轮模型错误卡继续隐藏；最终 failed/exhausted 显示错误详情，上一轮错误和工具错误不误删，原始日志不改。

**状态**：修复已测试，待审查 / 发版验收。

**回归触发**：改 `src/shared/model-output.ts`、`retry-groups.ts`、`model-retry.ts`；pi 流式事件形态变化。测试：`tests/model-output.test.ts`、`tests/retry-groups{,-backend,-renderer}.test.ts`、`tests/retry-groups-ui.browser.cjs`。

### R-model-05　项目级默认供应商不被桌面层静默覆盖

**需求**：项目在 `<cwd>/.pi/settings.json` 配置 `defaultProvider`/`defaultModel` 时，由 Desktop 新建/发送的会话使用 pi 按该配置解析出的模型；桌面渲染层不得把全局默认或粘滞的旧选择顶到项目级默认之上，除非用户对**当次**新建显式选择了模型。

**背景（2026-11 ashare-quant-agent 事故）**：项目级供应商 `ccr-project-…` 被两个新建会话在创建 ~1.5s 后 `set_model` 成全局 `ccr/ccr-opus`（渲染层 `draftModels[home:cwd]` 粘滞 + 发送路径无条件下发），且 pi 把错模型记进会话恢复链，重启/续接仍回不来；输入框新任务页显示的又是全局默认，用户无从察觉。

**验收**：
- 新任务页未显式选模型时，显示与 pi 解析同序的默认：项目级（带「项目默认」徽标）→ 全局；已选会话不受项目级默认外溢。
- 新任务页显式选择的模型只作用于**由它创建的那一个会话**（下发后草稿即清）；会话键草稿的腾位重连语义不变（PR #163）。
- 普通连接以 RPC 回读为准；项目期望与实际选择不同时按 R-model-06 确认。
- `<cwd>/.pi/settings.json` 缺失/损坏/字段非字符串时静默回退全局默认显示，不报错不阻塞会话。

**状态**：满足（本 PR；待发版验收）。

**上游依赖**：pi 内核 SettingsManager 项目级合并语义不变。

**回归触发**：改 `src/renderer/pi/adapter.ts` 的 `composerModelId`/发送路径模型下发/`refreshProjectDefault`、`src/main/pi/model-catalog.ts` 的 `readProjectDefaultModel`、`src/renderer/pi/PiReplicaApp.tsx` 的显示与拉取。测试：`tests/model-project-default.test.ts`、`tests/draft-model-scope.test.ts`（one-shot 用例）。

### R-model-06　普通入口首次发送前的模型一致性确认

**需求**：Desktop 普通连接（`trustProject: false` ≈ `pi --no-approve`，pi 会忽略项目级设置）新建会话后、**首次 prompt 下发前**，若项目期望模型（`<cwd>/.pi/settings.json` 的 `defaultProvider/defaultModel`）与 RPC `get_state` 回读的实际 provider/model 不一致（同 id 不同 provider 也算不一致），必须同时完整显示两者，用户确认后才把**该会话**切到项目期望模型并发送；确认成功以 `set_model` 后 `get_state` 回读一致为准。

**背景**：R-model-05 修的是「显示与草稿」层；普通入口 `--no-approve` 下 pi 实际按全局默认解析，新任务页却显示项目默认——显示层对齐不改变 RPC 事实，用户确认的模型和实际跑的模型仍可能不同（provider 不同、id 相同最隐蔽）。

**验收**：
- 首次发送前比较完整 `provider/id`（同 id 不同 provider 视为不一致）；确认文案同时显示项目期望与实际会话模型。
- 用户确认 → 只对**该会话** `set_model` 到项目期望模型，成功（get_state 回读一致）后才发首条消息；确认不改变项目 trust，不自动授权项目资源。
- 取消（含重试再取消）、切换失败、导航切走、并发/重复发送、腾位重连，都不能绕过确认把首条消息发出去；消息草稿在这些失败路径保留。
- 模型切换以 `get_state` 回读为准：`set_model` 后回读不一致即报错，不把请求值当作已生效。
- 首条消息被 pi 接受后要求即清除；后续普通追问不再确认。已有历史的会话不因项目有默认而获得确认要求。
- 用户显式选择的模型（新任务页草稿或运行中手选）算显式选择：显式选择与项目期望一致时不弹确认；确认要求可被显式选择改写，改写后按新选择校验。
- 既有「现有会话显式选择保留」「会话键草稿腾位重连沿用」语义（R-model-05 / PR #163）不变。

**状态**：满足（本 PR；待发版验收）。

**上游依赖**：pi RPC `get_state`/`set_model` 语义不变。

**回归触发**：改 `src/main/pi/backend.ts` 的 `connectInteractive`/`prompt` 首发 gate/`model` 代际参数/`applyModel` 回读、`src/renderer/pi/adapter.ts` 的 `confirmFirstPromptModel`/发送路径 firstPrompt、`src/main/index.ts`+`src/preload/index.ts` 的参数透传。测试：`tests/pi-backend.test.ts`（gates ordinary / keeps the unsent 用例）、`tests/pi-desktop-start.test.ts`（compares full / delayed first-model 用例）。



---

### R-model-05　模型目录随外部写入自动刷新

**需求**：模型配置（`models.json` / `models-store.json` / `auth.json`）被外部改写后，Desktop 模型目录自动刷新；Orchestrator 配对下拉与模型列表无需手动点「刷新模型目录」即可看到新模型。

**背景**：CCR 会按项目写入 `ccr-project-…` provider，pi CLI 登录写 `models-store.json`，用户也会手改 `models.json`。旧版 30s 巡检只看 `settings.json`/`extensions`/`skills`/`prompts`/`themes`，且 `resources-changed` 不重载目录——目录永远停在启动快照，用户实测「Orchestrator 模型必须刷新一次才出现」。

**验收**：
- 巡检覆盖三个模型配置文件；变更上报 `models-changed`，与 `resources-changed` 分离（资源变更不触发目录重载）。
- 渲染层收到 `models-changed` 即重载目录；run 上报目录里没有的模型（扩展 `registerProvider` / pi 侧新发现）同样重载；已在目录里的模型不触发重载（避免 run 事件风暴）。
- 巡检沿用异步 stat + 30s 粒度 + 不叠拍；首拍只建基线不上报。

**状态**：已实现，待发版。

**回归触发**：改 `src/main/pi/config-watch.ts`、host 巡检接线或 adapter 目录刷新条件时，运行 `tests/config-watch.test.ts`、`tests/model-catalog-freshness.test.ts`、`tests/model-catalog-freshness.browser.cjs`。

## 计划域（plan）

### R-plan-01　任务清单只显示最近一轮

**需求**：会话跨多个任务时，计划面板只显示"最近一轮"的计划。新一轮还没建清单时显示空，不复活旧任务的清单。

**验收**：
- 以最后一条用户消息划分轮次边界，只在其后扫描 `desktop_update_plan` 结果。
- 同轮内取最后一次成功结果，progress→result 收敛语义不变。
- 无用户消息（纯工具续跑）退回整段，保持可用。
- `saved` 集合只从当前轮收集，不跨轮误判。
- **主进程 `history.plan` 兜底与渲染层同一口径**（2026-12-24 修正）：只下发位于最后一条用户消息之后的清单；旧轮次清单**不论是否全部 completed 都不返回**。此前主进程只清除「全 completed」的旧清单、刻意保留未完成旧清单，导致实时解析在新轮次为空时旧清单被复活——用户在一个已交付的任务上看到 23 小时前的「进程 1/8」。
- 过期判定按「清单条目下标 vs 最新轮次边界」每次读取重算，不随单次扫描固化：增量解析追加一条 user 消息（没有新清单）时，memo 复用的旧清单同样立即失效。

**状态**：满足（v0.1.24 #123）；主进程跨轮口径 2026-12-24 修正，随下一版本发布。

**回归触发**：改 `conversation-plan.ts`、主进程 `session-index.ts` 的 `lastPlan`；pi 的 `desktop_update_plan` 工具结果形态变化。

**回归测试**：`tests/pi-conversation-status.test.ts`（渲染层轮次边界）、`tests/session-incremental-tail.test.ts` 的 `history.plan extraction`（主进程：跨 tail 窗口持久、全 completed/未完成旧清单均不残留、增量追加 user 立即过期、新轮次重建清单仍显示、畸形载荷不替换有效清单）、`tests/plan-turn-boundary.browser.cjs` + `tests/fixtures/plan-turn.vite.config.ts`（真实 Chromium 端到端：主进程 `SessionIndex` 经 `ssrLoadModule` 解析真实会话文件后由 `/plan-turn-data.json` 下发，驱动真实 `ConversationStatusPanel`，断言跨轮为 `0/0` 空状态、同轮为 `1/8` 且逐行状态类名正确、实时清单优先于 fallback；把 `session-index.ts` 换回修复前版本即红，DOM 实测 `1/8` + 8 行）。

---

### R-plan-02　Orchestrator 双模型同会话编排（切片 1：主进程阶段控制）

**需求**：用户为会话选定「规划者 A / 执行者 B」配对后，一次用户发送在同一 pi 会话内自动按阶段交替：规划 A → 执行 B → 复核 A；复核时 A 改写清单视为计划修订，重新派发 B，每条任务默认最多 2 次返工。纯问答（A 本回合未写清单，或 A 调用 `desktop_answer_complete` 声明「已答完」）只走 A，不启动 B。**复核通过不是终点：规划者必须再写一个面向用户的结论回合，对话最后一条是它对用户原问题的直接回答，不是复核者的验收表**（2026-12-21 用户实报：纯问答被派发执行后，最后看到的是「复核完成，验收通过」逐项复验表，完全答非所问）。停止立即取消，优先于任何自动续跑。

**验收**：
- 模型服务侧实际收到的回合序列严格等于阶段序列（A→B→A→B→A），同一 sessionFile 不变。
- 阶段切换以 `agent_settled` 为界，等上一角色真正结算后才切模型续跑；重复结算幂等，不产生重复交接。
- 续跑写入 `desktop-orchestrator-continue` 自定义消息，渲染层根据消息类型折叠。用户即使输入相同文字也保留原文。
- 运行中点停止后零续跑、零新模型请求；两个会话并行时模型请求按会话归属，互不串模型。
- 阶段 ↔ 权限联动：执行阶段切回用户批准的执行权限，规划/复核/结论阶段回到只读 plan。
- **结论收口（concluding 相位）**：复核通过（A 未改清单）→ 交接 `review-passed` 进入 `concluding`，由 A 在只读模式下按「直接回答用户最初的问题 + 关键证据，不输出验收表/复验过程，不调用工具」指令写结论；该回合结算即 `done`（交接 `concluded`），回合内再写清单不算修订、不得回到执行。模型服务侧回合序列为 A→B→A→A。
- **纯问答显式声明**：规划者首回合回答完用户问题、没有要执行者实施的工作时，调用 `desktop_answer_complete`（无副作用，plan 模式白名单内）声明；即使同回合顺手更新了任务清单也立即 `done`（交接 `answered`），不派发 B、不进复核。
- **声明即收口回合**：发出声明的那条 assistant 消息已带正文时，本批工具结果必须终止自动续跑（pi `terminate` 契约），不再向模型发第二轮请求。原因：一个超长上下文编排会话里，答完后那轮多余请求把会话中更早的图片消息当成了本轮输入（模型 thinking 原文为「用户发了空消息 + 图片」），随后重写已完成的旧任务清单并补了无关回复；这是该会话的实测证据，不推广成所有长会话必然行为。
  - **同批也要收口**：正文 + 顺手记的清单 + 声明挤在同一条回复里时，清单结果同样必须拿到 terminate（pi 只在同批每个结果都为 terminate 时跳过续跑）。清单工具生产上由 npm 包 `@wengine-ai/pi-plan-tool` 提供、内置副本须与它逐行一致，因此不得单方面改它的定义；做法是 desktop-policy 监听 `tool_execution_end` 时就地给结果补标记（pi 串行 await 监听器，事件里的 result 与批次判定读同一对象引用）。
  - **不收口的形状**：正文缺失时保留续跑让模型把答案写出来；转写不可读同样保留（宁多一次请求也不丢回答）；声明必须与本次调用同属一条消息（旧回合的声明不能替本批收口）；同批混入其他工具（如 read/bash）时不早停，因为那些结果确实需要回读。
  - **阶段隔离**：早停只适用于用户提问开启的规划回合。执行/复核/接管/结论回合由 `desktop-orchestrator-continue` 自定义消息开启，扩展据此拒授权；backend 侧同样只在 `planning` 阶段记录 `answered`，新任务 begin 时重置，因此执行者误调声明既不会被掐掉实施回合，也不会把任务误判为已答完。已知残余：从编排模型切到普通模型不重开进程，`PI_DESKTOP_ORCHESTRATOR` 在当前进程内仍为 1；此时只有「正文 + 声明(+清单)」这种模型自称已答完的批次会收口，与工具语义一致。
  - 回归：`tests/orchestrator-integration.test.ts`（真实 bundled pi：同批清单只发一次请求、正文+声明无工具结果续跑、排队追问仍送达、执行回合误调不截断不 answered、上一任务 answered 不影响下一任务审批、plan 模式答完不等审批）、`tests/plan-tool-provider.test.ts`（早停授权矩阵：独立/同批/事件顺序/续跑回合/新用户回合/非编排/无正文/空白正文/旧回合声明/失败结果/无关工具/转写不可用）。
- 回归：`tests/orchestrator-machine.test.ts`（相位与交接链）、`tests/orchestrator-integration.test.ts`（真实 bundled pi + 双模型：结论回合是最后一条且指令不含复核措辞；声明已答完零 B 请求；正文+声明只发一次模型请求、无工具结果续跑，排队追问仍送达；同批清单不派发执行者）、`tests/plan-tool-provider.test.ts`（声明工具的 terminate 判定：有正文/无正文/空白正文/按调用 id 定位/转写不可用 fail-safe）、`tests/orchestrator-final-answer.browser.cjs`（真实 Chromium：会话末尾是结论而非复核表，首答原位保留）。

- 已有普通会话空闲时可从模型菜单切入 Orchestrator。切换保留同一会话、历史、草稿与访问模式，下一次发送开始使用配对。

**状态**：已接入新会话与已有空闲会话的模型菜单及设置页。规划者和执行者可分别选择模型及思考等级；草稿选择按项目保存。显式 plan 在每次交付新计划时等待当前任务与版本的批准。

**上游依赖**：pi `set_model` RPC 不持久化为全局默认模型；`desktop_update_plan` 工具名；pi agent-loop 的工具批次 `terminate` 早停契约（同批每个工具结果都为 true 才跳过后续请求）。

**回归触发**：改 `src/main/pi/orchestrator.ts`、`backend.ts` 的 `prompt/advanceOrchestrator/stop`；pi 结算事件语义变化；`tests/orchestrator-*.test.ts`。

---

### R-plan-04　按项目选择 Orchestrator 配对

**需求**：用户可为当前项目指定规划者、执行者、思考等级和返工上限，项目设置保存在本机 Desktop 偏好中。

**验收**：项目配对优先于全局配对，新会话和已有会话按实际工作目录选择。保存一个项目的配对不影响其他项目。项目模型不可用则停止对应调用，绝不回退到全局（公司）模型。允许显式清除项目覆盖恢复全局配对；清除覆盖同样视为配对变更。设置页用下拉框列出侧栏项目和已有覆盖的目录，切换项目即可查看或修改它的配对，不必回侧栏切换会话；从未在 Desktop 打开的目录通过「其他目录…」选择。

- 设置页的项目选择器合并三类来源：侧栏项目（`desktopPreferences.projects`）、已有覆盖但不在侧栏的目录、以及「其他目录…」通过 `pickDirectory` 选中的目录（主进程归一为 canonical 路径）。已配置覆盖的项目带「已配置」标记；默认选中当前会话或输入框所属项目。选中项目后复用同一个配对编辑器，保存按 `(cwd, pair)` 写入对应项目。
- 有效配对按 canonical(cwd) 解析（`readEffectiveOrchestratorPair`：项目覆盖 → 全局 → undefined），通过目录符号链接打开也命中同一项；`pickDirectory` 在主进程边界即归一成真实路径，渲染层不做文件系统解析。
- 保存配对（新增/修改/清除）触发 `onOrchestratorPreferencesChanged`：仍按旧配对运行的任务立即取消，Desktop 按顺序发送 `clear_queue` 和 `abort`，设置保存等待旧运行时确认停止。工具结果不再触发旧模型续轮。排队追问在停止后保留在队列中（见 R-session-09），可逐条「立即」再次手动发送（使用新配对）或取回编辑。
- 所有发送/角色切换/队列编辑入口在远端操作前先 `checkProjectPair`，配对不一致或缺失即 fail-closed；`queueEdit` 在清队列前和应答后都检查配对。若保存与编辑并发，按清队列应答收回原文与附件，每个输入只保留一次。

**状态**：待发版。**上游依赖**：pi 的模型切换与状态回读。**回归触发**：项目偏好持久化、会话连接、模型切换、角色交接与队列路径，见 tests/orchestrator-{settings,composer,integration}.test.ts、tests/pi-backend.test.ts 与 tests/orchestrator-composer.browser.cjs。

---

### R-plan-05　返工耗尽后决策模型接管，目标未达成不停摆

**需求**：当规划者在复核阶段连续修订计划、返工次数达到 `reworkLimit` 后，任务不再以 `blocked` 终态停摆，而是进入 `diagnosing` 阶段：决策模型（规划者）保留同一模型、切回用户批准的执行权限，亲自完成剩余项。参考 Antigravity `/goal`「目标未验证完成前不允许提前结束」的不中断语义，但不引入新模型、不自动放行。

**验收**：
- 耗尽时的交接原因为 `planner-takeover`，阶段为 `diagnosing`、`activeRole` 仍是 `planner`；时间线显示「规划者接管 · 亲自执行」。
- 接管回合具备执行权限（与执行者同档，写工具可用），不再经过计划审批门；收口后恢复用户原始访问模式。
- 规划者在接管回合停止改写任务清单（`planToolCalls=0`）视为亲自完成，以 `takeover-accepted` 收口为 `done`。
- 护栏：接管后仍持续改写清单达 `ORCHESTRATOR_TAKEOVER_STALL_LIMIT`（3）次，判定决策模型自身停滞，以 `takeover-stalled` 转 `blocked` 并说明原因；不会无限烧钱循环。
- 用户停止优先于任何接管续跑（既有 `cancel` 不变）；新用户发送会取消未完成的接管任务。
- 角色交接去重键含 `reason`：接管 handoff 与上一轮 `executor-done` 同 taskId/role/planRevision 时仍各自派发一次，不被旧去重键吞掉。

**状态**：满足（本地）。**上游依赖**：pi `set_model`、custom message（`desktop-orchestrator-continue`）。**回归触发**：改 `src/main/pi/orchestrator.ts` 的 `onSettled/recordTakeoverTurn`、`backend.ts` 的 `advanceOrchestrator`、`extensions/desktop-policy/retry-continuation.mjs` 的 handoff 去重；见 tests/orchestrator-machine.test.ts、orchestrator-integration.test.ts、orchestrator-timeline.{test.ts,browser.cjs}、retry-continuation.test.ts。

---

### R-plan-03　离开计划模式后恢复工具注册表

**需求**：plan 冷启动收窄的工具集，在同一进程切回执行权限后必须恢复；执行者要能写文件，不能靠重启进程。

**验收**：
- Orchestrator 会话 plan 冷启动不传 `--tools` 硬白名单（pi 的 `--tools` 是进程级 allowlist，被排除的内置工具连注册表都不进）。
- 策略扩展进入 plan 时 `narrowToPlan` 收窄 active 集；离开 plan（控制文件变更或审批选「完全访问」）时 `restoreFromPlan` 恢复进入前已启用的工具集合。
- 规划/复核回合广播的工具集不含 write，执行回合含 write，且 write 真实落盘成功（无 "Tool write not found"）。

**状态**：满足（Orchestrator 会话）；非 Orchestrator 的 plan 冷启动仍保留 `--tools` 硬白名单，运行时切 plan 的既有路径不受影响。

**回归触发**：改 `extensions/desktop-policy/index.mjs` 的 `syncToolsForMode`、`backend.ts` launch 参数；pi 工具 allowlist 语义变化。

### R-plan-06　工作区只是默认范围：项目外读取与扩展工具走审批，不做硬拦截

**需求**：2026-12-03 实报——在 plan 回合里 `read('~/.pi/agent/AGENTS.md')` 被硬拒「目标位于项目目录之外」、`create_goal`/`get_goal` 被当「扩展或未知工具」直接拒绝，而同会话 `bash` 却能读写家目录任意路径：两个策略面不一致，紧急排障（清理误装的关机 LaunchAgent）时连只读复核都做不了。工作区应是**默认范围**而非强制边界：所有非完全访问模式下，项目外/敏感路径的**只读**访问与扩展/未知工具一律改为走既有审批卡（允许 / 始终允许本项目 / 完全访问 / 拒绝 / 自定义指引），由用户授权；授权后同会话同一目标不再重复问。

**验收**：
- `classify()`：`plan` 下只读工具访问项目外路径 → `ask`（不再 `deny`）；`ask`/`autoEdit` 下同样 `ask`；`fullAccess` 放行。写工具在 `plan` 下对项目外/敏感路径**仍 `deny`**（规划回合不落盘，且不弹审批）。
- 扩展/未知工具（`!builtin`，如 `create_goal`/`get_goal`/`session_handoff`）在 `plan`/`ask`/`autoEdit` 下 → `ask`；`fullAccess` → `allow`。
- `AGENTS.md` 移出敏感名单（它是说明文件不是执行配置），项目内读取在四种模式均 `allow`；`.env*`、`.git`、`.pi`、`.ssh`、`.aws`、`.gnupg`、`.codex`、`.npmrc`、`.netrc`、`auth.json`、`credentials*` 仍为敏感。
- 审批通过的只读调用写入 `desktop-policy-audit`（`decision: allow`）；plan 会话里项目外写直接 `block`、不调用 `ctx.ui.select`。
- 敏感正则不得含空分支（`(...|)` 会让 `split` 产生的空段命中，导致所有路径被误判敏感——本次实现过程中实际踩到并修复）。

**状态**：满足（本地）。

**回归触发**：改 `extensions/desktop-policy/policy.mjs` 的 `classify`（敏感正则、plan 分支）、`index.mjs` 的审批选项与 `approvedTargets`；新增模式或改变「始终允许本项目」语义时重跑 `tests/pi-access-policy.test.ts`、`tests/desktop-policy.test.ts`。

---

---

### R-plan-07　扩展/未知工具的审批可按工具去重

**需求**：扩展或未知工具（无文件 target）在非完全访问模式下走审批时，「始终允许本项目」必须对同一工具只问一次。

**背景**：#228 让这类工具也走审批，但去重 key 依赖 `decision.target`，扩展工具没有 target → key 为空串，去重永不命中，用户实报「切回非 yolo 模式后一直不停的问问题」。

**验收**：
- 去重 key 为 `toolName:target`（target 缺省为空串），同一工具批准一次后本会话不再追问。
- 不同工具互不放行；写工具/文件目标的去重语义不变。

**状态**：已实现，待发版。

**回归触发**：改 desktop-policy 审批去重逻辑时，运行 `tests/extension-tool-approval.test.ts`。

## 桌面界面域（ui）

### R-ui-02　Dock 完成角标按待查看的会话计数

**需求**：Dock 数字表示有完成结果待查看的后台会话数。同一会话的后续轮次和重复结算事件不增加计数。

**验收**：同一会话在后台结算 65 次仍显示 1，两个会话交错结算显示 2。窗口聚焦时完成不增加角标，回到应用时清零，清零后同一会话再次在后台完成可重新计入。副驾和空闲探测事件不计入角标。

**状态**：已实现，待发版。

**回归触发**：修改 `dock-badge.ts` 的计数或重置行为，或主进程的结算事件筛选和窗口激活接线时，运行 `tests/dock-badge.test.ts`。

### R-ui-03　折叠项目侧栏后收回宽度

**验收**：点击侧栏的折叠按钮后，项目和会话列表退出布局，聊天区获得释放的宽度。点击标题栏的展开按钮后，侧栏按原宽恢复。

**状态**：已实现，待发版。

**回归触发**：修改 Sidebar、TopBar 或侧栏布局时，运行 `tests/sidebar-toggle.browser.cjs` 检查完整的折叠与展开过程。

### R-ui-04　快捷键页独立读取偏好，设置快照按项目一次聚合

**需求**：打开、刷新或保存快捷键时，只读取 Desktop 偏好。设置快照按目录归并会话计数，避免会话增多时阻塞设置页和主进程。

**验收**：
- 完整设置快照持续未返回时，快捷键页仍可显示实际保存的绑定、录入新绑定并即时更新全局快捷键。手动刷新读回磁盘上的绑定。
- 每次快照对相同输入路径只做一次目录规范化来聚合项目。符号链接别名归入同一目录，保留已登记项目的顺序和首个登记名称，失效目录仍标为失效。

**状态**：已实现，待发版。

**回归触发**：改设置页数据加载、偏好 IPC 或项目汇总时，运行 `tests/shortcuts-loading.browser.cjs` 与 `tests/settings-snapshot-performance.test.ts`。

### R-ui-05　模型配置页必须支持滚动

**需求**：模型配置页在头部区块（默认项 / 项目编排配对 / 全局编排）较高时允许整页滚动；供应商列表与模型明细各自内部滚动，长列表不被压缩到不可读。

**背景**：用户实测整页滚不动、master-detail 被压成一小条。根因是 `.pi-settings__content--fill { overflow: hidden }` 覆盖了基础 `overflow-y: auto`，头部又是 `flex-shrink: 0` 全高。

**验收**：
- 模型配置页 `overflow-y: auto`；头部 + 列表超出视口时整页可滚到底。
- `.pi-models-split` 有确定高度上限（`clamp(420px, 62vh, 1000px)`），不随内容撑开（openrouter 数百个模型也不会把页面拉成几千像素），两栏内部滚动。
- 点击列表底部供应商后明细仍可见，不需要滚回页顶（focus scroll-into-view 的小幅位移可接受）。

**状态**：已实现，待发版。

**回归触发**：改 `settings.css` 的 content--fill / models-split 布局时，运行 `tests/models-settings-scroll.browser.cjs` 与 `tests/models-split-adaptive.browser.cjs`。

## 渲染域（render）

### R-render-01　长会话流式输出不卡顿

**需求**：大会话流式输出（150ms 一拍 delta）期间，输入与界面不卡。

**验收**：
- 流式期间主进程单次同步阻塞 < 50ms（实测修复前：history() 每次 scan() 热 173ms/冷 3.5s，103.7MB 会话 dirty 全量重解析 421ms）。
- 渲染层 memo 子组件不被每次 render 新建的对象击穿。
- Desktop 历史 IPC 不重复传输界面未消费的 toolResult 顶层图片 base64；只做传输投影，内部历史、fork/续接、用户图片和工具 details 必须无损。回归：`tests/renderer-history.test.ts`；真实 Electron 对照：`tests/renderer-history-ipc.electron.cjs`。
- **主进程不得持有会话索引的文件系统工作**：目录遍历、会话文件读取/解析、分支维护、全文搜索、大纲聚合、子代理状态恢复与 fork 副本写盘全部在独立 utility process（`index-worker-entry.ts`）内完成；主进程只保留有界镜像——会话元数据列表 + 每个已订阅 key 最近至多 256 条/4MB 的分支尾窗（`index-client.ts`；投影图片/超长文本并标记，至少保留 64 条身份骨架，单条异常超限则窗口不可用）。同步镜像读要么满足所请求的尾窗，要么抛 `IndexUnavailableError` 走既有 fail-closed 路径，**不得返回静默截断或崩溃前冻结的数据**。`compaction_end` / `agent_settled` / 自动重试 / 哨兵结算等事件时刻读取必须走 `branchTailAsync` 的 owner 增量解析真值，不得将 120ms 推送镜像当成落盘真值。不变量：**全量无损 entries 永不跨进程回主进程**（historyAsync = 尾窗 + 传输投影；remotePage = 分页；search/outline/recoverSubagents 在 worker 内算完只回有界结果；forkCopySource 在 worker 内落盘只回路径）。缺省 history 在 worker 边界收敛为 tail 500（带 truncated），entries 始终与 branch 同窗；用量统计在 worker 内聚合后回传。窗口创建不等待索引冷扫，首个 sessions IPC 保持渲染层既有加载态，快照就绪后广播补刷新。worker 意外退出按 200ms/1s/3s 退避最多重启 3 次，重启窗口清空尾窗镜像、保留元数据到新快照原子替换，新 worker ready 且订阅恢复后才 flush 全部 `ready()` waiter；fatal/close 也必须唤醒所有 waiter。重启窗口内 owner 请求立即 fail-closed，60s 无应答判死并有界重启；超限才置 fatal 并留痕；主动 `close()` 永不重启。回归：`tests/index-worker-client.test.ts`。
- 2026-10-20 实测（同机、真实数据 367 会话/1.1GB、最大单文件 210MB，`/tmp/pd-worker-proof.mjs` 跨进程探针）：冷扫 6.7s 工作量仍在，但主线程最大事件循环延迟 7.5ms（旧架构为整段同步阻塞）；热扫 449ms → 45ms（拒绝 stamp 缓存）；读最大会话一屏历史 14ms；200 次元数据同步读合计 1ms。**证据边界**：这证明主线程不再被索引工作阻塞，不等于端到端输入 p90 已达标——仍需在真实 app 里用 `__piPerf.report()` 与 main-perf.log 时间戳对照复测（2026-10-19 的 p90=520ms/max=2909ms 是聚合值，非因果对齐样本）。方案与选项见 `docs/design/input-lag-multicore.md`。
- 大会话历史读取不全量重读：落盘会话走增量 tail 解析（session-index），运行中会话的 `get_entries(since=leafId)` 增量契约待接入（切片 2c）。
- 非 pi `.jsonl` 已成功读取但没有有效会话头时，按真实路径及 `ino/size/mtime/ctime` 缓存拒绝结果；全扫、watch 与轮询不重复读取/解析未变内容。追加补齐（包括未完整 header）、同尺寸改写、替换、截断后重新识别，删除后清理；瞬态读取错误可重试，旧 history/dirty/branch/plan/outline 不残留。保留原兜底扫描频率、嵌套可见性及 sidecar 语义。回归：`tests/session-rejected-files.test.ts`。该优化只消除已拒绝文件的重复解析，不代表冷扫描或多秒端到端输入卡顿已根治。
- **统一 IPC 入口（`local-pi:*` 唯一注册点）必须先校验来源、再执行业务，且严格一次**：不得为
  「先跑一遍拿返回值、跑完再校验、校验通过后又跑一遍」的形态。旧入口（d4f7d94）正是如此：
  合法同步调用业务执行两遍——每次 IPC 的主进程开销翻倍，`history()` / `sessions()` / `scan()`
  这类同步热路径直接双倍阻塞主进程（与本条「单次同步阻塞 < 50ms」的验收口径冲突）；异步 handler
  在提前 `return promise` 处根本走不到校验行，未授权调用照样拿到结果。修复后：授权在任何业务
  执行之前，同步值 / Promise 返回 / throw / rejection 四种语义原样透传，慢调用计时每次调用恰记录
  一次（含失败路径）且记录失败被就地吞掉——观测不得影响业务，也不得制造 unhandled rejection。
  回归：`tests/ipc-entry.test.ts`（授权先于业务、非法 sender/frame/窗口缺失时业务零执行、四条
  返回语义、计时恰一次、记录抛错不外溢、`index.ts` 接入约束——helper 不得变成孤岛）。

**状态**：大部分满足。**主进程冷扫描/解析的 worker 隔离已实现**（2026-10-20，`IndexPort` + utility process，实测主线程最大 loop 延迟 7.5ms，见上条证据与边界）；非 pi `.jsonl` 的重复解析已消除（热扫 449ms → 45ms）；统一 IPC 入口的业务双执行与异步绕过授权已修。切片 1（labelsFor 缓存，v0.1.24 #120）已修 memo 击穿；切片 2a/2b（history() 去全扫 + 增量 tail 解析，实测 421ms → 平均 6.3ms）已修（PR #128）；**渲染侧热路径（Phase 2，实测 sentConversationMessages 热路径 259ms/拍 → 流式 tick 10-12ms，22×）：anchorOf/indexById O(1) 化 + 排序锚值预计算 + segment 整段缓存（branch 数组身份隔离，live/tools 内容签名穿透）+ ChatView queue/scrollRequest props 稳定化**；**统一 IPC 入口的「业务双执行 + 异步绕过授权」已修**（自 0.1.30 计时埋点 `a1c4f7c` 引入：它把原本「先校验 → `return fn(...args)`」的入口包成「先跑业务 → 校验 → 再跑业务」；修复即恢复该语义并保留埋点——提取 `src/main/ipc-entry.ts`，`index.ts` 的 `handle` 改为 `createIpcHandle`，123 个通道注册点逐字不变；合法同步调用的主进程工作量减半，未授权同步/异步调用一律零业务执行）；剩余：运行中会话改走 RPC get_entries（切片 2c）、可选虚拟化（切片 3）、活动段/历史段 useMemo 拆分（A1，若剩余 10ms/拍仍感知卡再做）。

**回归触发**：改 `session-index.ts`（增量偏移/快路径、拒绝 stamp 缓存及 scan/watch/poll 失效一致性）/`adapter.ts`（sentConversationMessages 及其 segment 缓存）/`PiReplicaApp.tsx`（ChatView props 稳定性）/`src/main/index.ts` 的 `handle` 工厂与 `src/main/ipc-entry.ts`（统一入口的授权顺序、执行次数与计时语义）；pi RPC `get_entries` 增量契约变化。缓存正确性由 `tests/sent-conversation-cache.test.ts` 钉住（同 id live 内容增长/历史身份恒定/late progress 穿透/refresh 追加）。

### R-render-02　聊天图片可显示、可下载（blob URL 与 CSP/主进程契约一致）

**需求**：会话里的图片（用户附件、生图结果）必须能显示、也能从灯箱下载原图。图片 URL 由 `image-url.ts` 用 `URL.createObjectURL` 生成 blob: URL（为压 base64 常驻内存，见该文件注释里的 195MB 大会话实测），因此上下游两处契约必须同时成立：CSP 的 `img-src` 放行 `blob:`，下载链路把 blob: 归一化成主进程认的 data URL。

**验收**：
- `src/renderer/index.html` 的 `img-src` 含 `blob:`（同时保留 `'self'` / `data:` / `https:`，不能为了修一个丢其他）。
- `connect-src` 必须显式含 `blob:` 与 `'self'`：灯箱下载用 `fetch(blob:)` 读回内存字节，CSP 的 fetch 走 `connect-src` 而非 `img-src`；缺省时回退 `default-src 'self'` 会被拒（真实 Electron 实测 `Failed to fetch`）。不得顺带放开 `http:`/`https:`/`*` 出口。
- `script-src` 保持 `'self'` 单值（不得引入 `unsafe-inline` / `unsafe-eval` 兜底）。
- 附件图片缩略图与灯箱大图、生图结果网格都能正常显示（不出现 CSP 裂图）。
- **灯箱「下载原图」端到端可用**：附件图片的 blob: URL 必须先归一化成 `image-file.ts` 的 `imageDataUrl` 认的 data URL 再过 IPC（主进程无法解析 blob: 协议）。
- 回归测试：`tests/renderer-csp.test.ts` 断言真实源文件的 `img-src` 允许 `blob:` 且其余来源未丢、`connect-src` 含 `blob:` 但无网络出口；`tests/image-download.test.ts` 断言归一化输出能通过主进程同一套校验（不是「看起来像 data URL」）；`tests/csp-blob.electron.cjs`（`npm run smoke:csp-blob`）在真实 Electron 里钉住图片显示 + `fetch(blob:)` + XHR 三者同时可用且 0 CSP 违规。

**状态**：待发版验收（本分支修复同根因三处缺陷，均自 0.1.28 `fe11050` 引入 blob URL 起存在：① `img-src` 不含 `blob:`，Console 刷 "Refused to load the image 'blob:file:///...'"，附件图片全部裂图而 UI 侧无异常；② 下载把 blob: URL 直接传给只认 data URL 的主进程；③ 归一化改用 `fetch(blob:)` 后，`connect-src` 未放行 blob:，真实 Electron 下 fetch/XHR 均被 CSP 拒——②③任一不修，保存对话框都不弹，用户只看到通用「图片保存失败」。2026-10-19 Electron 33 探针实测：仅 `img-src blob:` 时 img=ok、fetch/xhr=error；补 `connect-src 'self' blob:` 后三者全 ok 且无新增网络出口）。

**回归触发**：改 `src/renderer/index.html`（CSP）、`image-url.ts`（若换回 data URL 或改用自定义协议）、`shared/image-download.ts`（下载归一化）、`main/pi/image-file.ts`（下载校验）、Electron 升级（webSecurity / CSP 处理变化）。

---

## 自动化域（automation）

### R-automation-01　定时任务默认跑在项目原会话；重复指令不重复执行

**需求**：定时任务（desktop_schedule 工具 / 自动化页）默认（sessionMode=reuse）必须执行在项目下最近活跃的原会话——会话正忙（running）按 followUp 排队、同项目并发的多个自动化 run 在同一会话串行投递；只有创建时明确选「独立新会话」（fresh）才开新会话。完全相同的创建指令（同名、同 prompt、同 schedule、同项目）不得落第二个任务。

**背景**：2026-10-23 实测一个请求落了两个同名任务，到点 6ms 内先后触发——一个接上原会话、另一个撞上旧的「同项目已有自动化在跑→新建隔离」互斥分支开了独立会话，用户看到两份执行。

**验收**：
- reuse 模式下，同项目已有自动化 run 在跑时，后续 run 投进同一会话并在其收尾后串行投递（会话锁保护 waiter/stepGuard 单槽），不新建隔离会话；事件归因始终指向持锁投递的 run。
- bridge create 幂等：已存在同项目+同名+同 prompt+同 schedule 的 enabled 任务时，直接返回既有任务（`duplicate: true`），不重复落库；schedule 或 prompt 不同则正常新建。
- fresh 模式仍新开独立会话并应用任务配置；等锁期间被停止的 run 不投递任何步骤。

**状态**：实现与测试通过，待审查 / 发版验收。

**回归触发**：改 `automation-service.ts`（resolveSession/execute/onPiEvent）、`automation-bridge.ts`、`extensions/desktop-schedule/index.mjs`。测试：`tests/pi-automation.test.ts`（2d 同会话串行）、`tests/desktop-schedule.test.ts`（幂等创建/文案）。

### R-automation-02　取消定时任务必须按调用方可见的标识精确命中，不得假报成功

**需求**：`desktop_schedule(action:"cancel")` 的目标标识必须能被调用方可靠获得，且**任何未命中都必须显式报错**——不能返回 `ok:true` 而什么都没删。

**背景**：2026-10-28 实测 4 次 cancel 全部返回「已删除定时任务。」，任务却留在 `automations.json` 继续按 schedule 触发（litellm 生产切库轮询任务每 15 分钟空跑）。根因：bridge 把 `payload.id` 直接交给 `deleteTask`（`filter(t => t.id !== id)`），而任务真实 id 是 `randomUUID()`；`list` 只回 `{id,name,...}`，调用方自然把**任务名**当 id 传入，filter 一条都不中却仍回 `ok`。

**验收**：
- 标识解析顺序：先按 `t.id === query` 精确匹配；未命中再按 `t.name === query` 匹配。
- 按 name 唯一命中才删除；**命中多个必须返回 `ok:false` + `candidates:[{id,name,nextRunAt}]`**，由调用方选定，绝不猜测。
- 一个都不命中（或 query 为空）返回 `ok:false`，并附上现有任务 `[{id,name}]` 便于核对。
- 删除成功返回 `removed:{id,name}`，调用方能确认删的是哪一个。
- 回归：`tests/pi-automation.test.ts`（按 name 取消 / 按真实 id 取消 / 无匹配报错 / 重名拒绝猜测并给 candidates / list 暴露 enabled）。

**状态**：实现与测试通过，待审查 / 发版验收。

**回归触发**：改 `automation-bridge.ts` 的 cancel 分支、`AutomationService.deleteTask/snapshot`、`extensions/desktop-schedule/index.mjs` 的工具描述（必须让模型知道可以传 name）。测试：`tests/pi-automation.test.ts`、`tests/desktop-schedule.test.ts`。

### R-automation-03　运行中的定时任务可删除：先标记、本轮结束后移除

**需求**：`desktop_schedule(action:"cancel")` 与自动化页删除一个**正在运行**的任务时，不得拒绝也不得假报已删除——标记 `pendingDelete` 并立即停用调度（不再触发后续运行），当前运行不受影响、自然跑完保留结论，run 收尾后由服务自动真正移除（2026-12-10 实报：每 5 分钟的自取消任务 6 轮 cancel 全部被拒，只能靠界面自动化在运行间隙删掉）。

**背景**：旧 `deleteTask` 对「存在 live run 的任务」无条件拒绝（「请先停止此任务的运行」），而自取消场景下发起删除的会话本身就是那条 live run，构造上必然失败。原检查的实质意图是「防止运行中的 run 失去任务定义」，延迟删除保住定义直到 run 结束，实质意图不破。

**验收**：
- 运行中删除：`deleteTask` 返回 `{pending:true}`，任务保留且 `pendingDelete:true`、`enabled:false`；本轮 run 不被打断（不调 `backend.stop`），正常结算。
- 收尾移除：run 结束（succeeded/failed）、手动 `stop()`、会话 `stopping` 事件、客户端重启把 live run 置 `interrupted`——任一收尾点后无 live run 即真正移除任务；运行记录保留。
- 幂等与防复活：对已标记任务再次 delete 返回 `{pending:true}` 不报错；`toggle`/`saveTask`/`runTask` 一律拒绝（「任务已标记删除，等待本轮运行结束后移除」），tick 不再触发。
- 无 live run 时删除行为不变：立即移除，返回 `{pending:false}`（R-automation-02 语义不变）。
- bridge：运行中 cancel 返回 `{ok:true,pending:true,note:"本轮结束后自动移除，期间不再触发"}`，不带 `removed`——不假报成功；工具描述同步告知模型可自取消及其延迟语义。
- UI：删除中任务卡片显示「删除中」徽标与「本轮结束后移除，不再触发」，不渲染启用开关，「立即运行」「编辑」禁用，删除按钮保持可用；正常任务渲染不受影响。
- 回归：`tests/pi-automation.test.ts`（标记/继续执行/收尾移除/幂等/防复活/stop 收尾/立即删除/重启清扫）、`tests/desktop-schedule.test.ts`（bridge pending 返回）、`tests/automation-pending-delete.browser.cjs`（真实 Chromium：徽标/禁用/正常任务不受影响）。变异验证：去掉 `execute` finally 的清扫或 UI 的 pendingDelete 分支，对应用例必红。

**状态**：实现与测试通过，待审查 / 发版验收。

**回归触发**：改 `AutomationService` 的 deleteTask/toggle/saveTask/runTask/execute/stop/onPiEvent/tick/dispose/构造器、`automation-bridge.ts` cancel 分支、`src/shared/automation.ts` 的 `pendingDelete` 字段、`AutomationsPage.tsx` 任务卡片时必须同步本条。

### R-render-07　压缩中拒发完全静默，正文退回输入框

**需求**：发送被 pi 内核以「压缩进行中」拒绝（`Cannot submit a prompt while compaction is in progress`）时，**不做任何错误呈现**——不写全局错误横幅、不写对话内错误卡；输入内容退回输入框，压缩结束后由用户自行重发（用户 2026-10-27 先要求进对话流，2026-10-28 进一步要求「都取消好了」）。

**验收**：
- 分类口径集中在 `src/shared/send-error.ts#classifyTransientSendError`，**只**匹配内核 compaction 拒发文案；连接数满、模型刷新中、停止未确认、进程退出、鉴权、网络等其他失败**一律走全局错误横幅**，不得被静默吞掉（审查 P1）。
- 命中 compaction 时：`send` 的 catch 不得写 `error`/`errorKey`、不得写任何对话流提示状态、不得留下 `sends`/`sentAt`/`pendingPrompt` 痕迹；草稿与附件按归属会话还原（不覆盖用户新输入）。
- 真实失败仍走全局横幅并还原草稿/附件（既有行为不变）。
- 回归：`tests/inline-send-error.test.ts`（分类边界/静默无痕迹/真实失败走横幅）、`tests/silent-compaction-reject.browser.cjs`（真实浏览器：无 `.pi-banner--error`、无 `.pi-send-error`、对话流不显示拒发原因与 IPC 前缀、草稿可重发）。

**状态**：实现与浏览器验证通过，待发版验收。

**回归触发**：改 `adapter.ts` 发送 catch 与 `send-error.ts` 匹配口径；pi 内核新增/改写拒发文案时必须同步分类表，且扩大「静默」范围前先证明它确实是「无需用户动作、重试即可」的临时状态。

### R-render-08　远程控制页搜索框不被连接失败锁死

**需求**：手机端远程控制页（`remote-server.ts` 的 `viewerPage`）的项目/任务搜索框只读本地 `sessions`，与 `/api/state` 是否成功无关。二维码失效、连接失败、token 过期时不得把输入框永久置为 `disabled`——用户 2026-10-28 反馈「连接失败后这个输入框还不能修改」，留下一个既无数据也无法输入的半死状态。

**验收**：
- 静态页面不写死 `disabled`（初始即可聚焦输入）。
- `loadState()` 失败分支显式把 `projSearch.disabled` 复位为 `false`，与「连接失败」文案、列表清空保持一致的可用状态。
- 成功分支仍按原逻辑启用；搜索输入事件（`input` → `renderProjects`）不依赖网络。
- 回归：`tests/remote-server.test.ts`（静态页无写死 disabled、失败分支复位）、真实浏览器（`/api/state` 401 场景下 `disabled=false` 且可输入）。
- 不放大范围：本条目只修「输入能力被锁死」，不承诺连接失败时搜索仍有结果（`sessions` 为空时列表本就显示「正在连接桌面端…」）。

**状态**：已修复，单测 + 真实浏览器验证通过，待发版验收。

**回归触发**：改 `remote-server.ts` 的 `viewerPage` / `loadState` / 项目视图状态机；新增任何「连接态 → 控件禁用」逻辑时，先证明该控件确实依赖网络数据。


---

### R-render-03　对话中的文件引用可在右侧查看

**需求**：消息中的内联代码文件路径和 Markdown 本地文件链接可点击，在右侧工作台查看当前文件，而不触发主窗口导航。

**验收**：
- 相对路径按当前会话项目目录解析；支持绝对路径、`文件:行号[:列号]` 和 `#L行号`，定位到对应行。
- 复用文件预览 IPC 与工作台，消息引用优先展示完整文件内容，不强制跳到 Git diff；原有工具卡的历史修改预览保持不变。
- 只在用户点击时读取；代码块、URL、命令和普通标识符不误识别，不嵌套交互元素；按钮可键盘操作。
- 缺失文件明确提示；晚到的旧请求不得覆盖新选择、跳到别的会话或重新打开用户已关闭的面板。

**已知边界**（2026-12-11 独立审查补充）：
- **无分隔符拼接只对「字节级切分」无损**。若上游出现「左块尾非换行/空格 + 右块头是块级 Markdown 标记（`##`/`- `/表格）」的非字节切分形态，拼接会把标题/列表首项/表格粘进上一行而退化（实测 SSR 可复现）；`plan-document.ts` 原用 `.join('\n\n')` 的块级安全网在合并后亦失效。真实数据否证其可达性：57 个桌面转录、2400 条多 text 块助手消息、139 对相邻块中该危险形态 **0 例**（切点全落在行内），且 `adapter.ts` 的 `clean` 只剥 ANSI 不 trim，故拼接是原始字节流无损还原。若将来出现该形态，需改为「按切点是否行内决定拼接/补换行」，不在本条范围。
- **折叠判定行为变更**：合并后一个 text run 只剩一个 part，会同时成为 `execution.ts` 的 `lastTextIndex`，使「最后一个 text 恒为结论」的豁免生效——对「末尾以工具调用收束」的轮次，原本折进过程组的大段叙述可能翻到可见结论区。用户实报形态（残片不再孤悬）正是想要的；属行为变更非 bug，发版验收时扫一眼老会话尾部。
- **流式占位间隙窄抖动**：`stream-delta` 对零事件的 index 留纯 `{}` 占位块，投影时不产出 part，合并会跨过去把两段粘一起；落盘成真 toolCall 后又拆开。真实流式序列（toolcall_start 占位）不复现，仅「某 index 整条流零事件」的窄路径。
- **跨消息切分不在覆盖内**：若上游把一半链接放进前一条 assistant 消息、另一半放进后一条，本修复按设计不救（跨消息绝不合并）。当前 3/3 实报均为同消息内；CHANGELOG/本条不声称「所有断链」都治。
- **测试覆盖口径**：本仓库 95 个 `.browser.cjs` 均不在 vitest include、`release.yml` 无测试步骤，浏览器用例是手工关卡而非 CI 兜底；跨消息守卫已另补 npm test 内的 render boundary 单测（见验收）。

**状态**：实现与浏览器验证通过，独立审查无 P0（P1 守卫可检出性已补单测、P2 已知边界已记录），待审查 / 发版验收。

**回归触发**：改 `ChatMarkdown`、`file-references.ts`、`PiReplicaApp.tsx` 文件预览入口。测试：`tests/chat-file-references.test.ts`、`tests/chat-file-preview.browser.cjs`、既有 `pi-file-preview/pi-tool-file-preview` 回归。

### R-render-04　设置 → 关于显示真实 Desktop 版本

**需求**：设置页「关于」展示的版本必须是主进程 `app.getVersion()` 的真实版本，不得保留任何硬编码占位串。

**验收**：
- `SettingsPage` 的版本字段来自 `SettingsProps.appVersion`，由 `PiReplicaApp` 传 `s.env.desktopVersion`（主进程 `withAppVersion` 注入）；preview/demo 未传时降级为 `—`，不显示假版本。
- 回归：`tests/settings-version.browser.cjs`（显示 0.1.36 且不含 `0.1.0-desktop`）。

**状态**：满足（v0.1.37，issue #168；浏览器红/绿与全量测试通过）。

**回归触发**：改 `SettingsPage` InfoPane、`SettingsProps`、PiReplicaApp 的设置页接线、版本注入链路（host.withAppVersion / environment.desktopVersion）。

---

### R-render-05　聊天 file:// 交付文件链接可打开（非死链）

**需求**：assistant 消息中以 `[名称](file:///绝对路径)` 形式交付的本地产物（PNG/PDF/HTML 等）必须可点击打开；http(s) 链接继续走系统浏览器，任何链接点击都不得触发主窗口顶层导航。

**验收**：
- `ChatMarkdown` 通过 `markdownUrlTransform` 保留 file:// href（react-markdown 默认 `defaultUrlTransform` 的 safeProtocol 白名单不含 file，会把 href 剥成空串）。
- 点击 file:// 链接经 `fileUrlToPath` 解码（中文、%20、Windows 盘符；拒绝远程 host/非 file 协议/NUL）后走 `openLocalFile` IPC：文档型扩展名（图片/PDF/HTML/Markdown/文本等白名单）用系统默认应用打开，目录在文件管理器打开，**可执行载荷与未知类型（.app/.command/.exe/无扩展名等）只在 Finder 显示**，不因一次点击变成执行入口；文件不存在明确报错。
- 其他非 http(s) 协议一律 preventDefault，不出现「有下划线但点了没反应」的死链，也不允许 about:blank 导航。
- 回归：`tests/chat-file-url.test.ts`（URL 解码/安全过滤）、`tests/open-local-file.test.ts`（打开 vs 显示的安全门）、`tests/chat-file-link-click.browser.cjs`（真实点击 → openLocalFile 收到解码路径、http 行为不变、无导航）；既有 `tests/chat-link-click.browser.cjs` 必须保持绿。

**状态**：本分支实现，浏览器与单测验证通过，待审查 / 发版验收。

**回归触发**：改 `ChatMarkdown`（components.a / urlTransform）、`file-url.ts`、`open-local-file.ts`、`openLocalFile` IPC 与 preload 暴露；react-markdown 升级（默认 URL 过滤策略变化）。

---

### R-render-06　工作台 HTML 文件可渲染预览，渲染/源码由用户选择

**需求**：文件预览对 `.html/.htm` 交付文件默认展示渲染效果，用户可一键切回源码查看；不强制单一视图。

**验收**：
- 默认渲染：iframe `sandbox="allow-scripts"`（opaque origin，无同源权限）+ `srcDoc` 内联渲染当前磁盘内容；不为主任务放宽全局 CSP。
- 「源码」切回既有高亮源码视图；切换预览文件时回到渲染视图。
- 「系统打开」按钮（runtime 具备 `openLocalFile` 时显示）交系统默认应用处理交互式页面。
- 回归：`tests/workbench-html-preview.browser.cjs`（默认渲染/sandbox/srcdoc、切源码、切回渲染、系统打开）；`tests/workbench-home.browser.cjs` 保持绿。

**状态**：本分支实现，浏览器与全量测试通过，待审查 / 发版验收。

**回归触发**：改 `WorkbenchPanel.tsx`（files 渲染分支）、`workbench.css` 预览样式、`openLocalFile` IPC 面；react/CSP 策略变化（sandbox iframe 行为）。

---

### R-collab-04　plan 收窄的工具表跨重启恢复

**需求**：会话被 plan 收窄（Orchestrator 编排或计划模式）后，无论进程重启、运行中切模式还是切换模型，工具表都能恢复到收窄前的完整集合。

**验收**：
- 收窄时把收窄前工具表持久化到 transcript（desktop-plan-loadout 条目，不发给 LLM）。重启后 session_start 在执行模式下从快照恢复；运行中经模式文件切离 plan 时同样恢复。
- 恢复过的快照不重复应用（desktop-plan-restored 标记）。plan 模式下重启不把重放的收窄集误存为新快照。
- 存量旧会话（无快照条目）按 plan 收窄签名自愈：系统消息 toolsAdded 含 desktop_update_plan 且 toolsRemoved 非空时，把仍注册的被移除工具加回 active 集。
- 任何模式都不再传 --tools 硬白名单（含 plan 冷启动）：pi 的 --tools 是进程级 allowlist，排除的内置工具无法恢复。plan 只读边界由策略扩展收窄 active 集承担，grep/find/ls 在收窄集内按名字激活（pi 1.7 默认 active 集不含它们）。

**状态**：已实现，待发版。

**回归触发**：改 desktop-policy 收窄/恢复逻辑或 backend --tools 参数时，运行 `tests/plan-loadout-restore.test.ts`、`tests/plan-tool-modes.test.ts`、`tests/rpc-full-args-smoke.mjs`。

### R-collab-04　plan 收窄的工具表跨重启恢复

**需求**：会话被 plan 收窄（Orchestrator 编排或计划模式）后，无论进程重启、运行中切模式还是切换模型，工具表都能恢复到收窄前的完整集合。

**验收**：
- 收窄时把收窄前工具表持久化到 transcript（desktop-plan-loadout 条目，不发给 LLM）。重启后 session_start 在执行模式下从快照恢复；运行中经模式文件切离 plan 时同样恢复。
- 恢复过的快照不重复应用（desktop-plan-restored 标记）。plan 模式下重启不把重放的收窄集误存为新快照。
- 存量旧会话（无快照条目）按 plan 收窄签名自愈：系统消息 toolsAdded 含 desktop_update_plan 且 toolsRemoved 非空时，把仍注册的被移除工具加回 active 集。
- 任何模式都不再传 --tools 硬白名单（含 plan 冷启动）：pi 的 --tools 是进程级 allowlist，排除的内置工具无法恢复。plan 只读边界由策略扩展收窄 active 集承担，grep/find/ls 在收窄集内按名字激活（pi 1.7 默认 active 集不含它们）。

**状态**：已实现，待发版。

**回归触发**：改 desktop-policy 收窄/恢复逻辑或 backend --tools 参数时，运行 `tests/plan-loadout-restore.test.ts`、`tests/plan-tool-modes.test.ts`、`tests/rpc-full-args-smoke.mjs`。

### R-collab-05　Orchestrator 编排对用户透明

**需求**：双模型编排是内部执行机制，不把内部相位暴露成用户可见的 UI 状态。

**验收**：
- 对话流中不渲染「角色切换时间线」（规划者/执行者相位切换卡片）；普通消息渲染不受影响。
- 输入框的访问模式菜单显示**用户自己选择的模式**（`run.userMode`），而不是规划/复核相位内部切换的 `plan`；编排结束后仍显示用户模式。
- 斜杠命令对编排透明（R-collab-08）：技能与模板在编排会话可用；**空闲时**扩展命令（如 `/goal`）也可用——编排状态机对其自管的回合保持被动（不 begin、不认领、不改用户模型与访问模式），不会把内部相位变成用户可见的失败。斜杠菜单空闲时展示全部命令，仅在任务运行中过滤扩展命令（此时扩展命令会插入执行者回合而被拒）。
- 续跑标记的历史投影（`orchestrator-continuation`）保留：它只用于内部续跑，不构成新的可见卡片。

**状态**：已实现，待发版。

**回归触发**：改 ChatView 编排展示或 AccessModeMenu 取值时，运行 `tests/orchestrator-transparency.browser.cjs`、`tests/access-mode-display.test.ts`、`tests/orchestrator-continuation.test.ts`。

### R-collab-08　受限模式对斜杠命令分类：计划模式拒绝；编排无活跃任务时放行（编排被动）、任务活跃时拒绝

**需求**：计划模式与编排模式对 `/` 开头的输入按 pi 内核语义分类（数据驱动，用 `get_commands` 的 `source`，不维护硬编码白名单）：
- **技能（`/skill:<name>`）与 prompt 模板**：内核在回合开始前做纯文本展开，展开后就是普通文本、走正常回合，对编排状态机完全透明 → 两种受限模式都**放行**。
- **扩展命令（source=extension，如 pi-goal-x 的 `/goal`）**：handler 立即执行并自行管理回合（`sendUserMessage` 起引导式起草回合，内核回 `disposition:'handled'`）。
  - 编排**无活跃任务**时：**放行且编排被动**——backend 对该输入跳过 `machine.begin()`/`applyRole`，命令自管的回合作为普通回合运行、编排不认领，随后的普通输入照常开启任务。旧设计（#236，begin 先于 disposition）会让不产生回合的命令把任务挂在 planning 永久等待——跳过 begin 后挂死条件不存在。用户 2026-12-11 实报「goal 命令怎么没有了」：根因正是菜单过滤 + 后端拒绝让编排会话完全无法使用 /goal。
  - 编排任务**活跃**时：**拒绝**（文案点名命令与「插入执行者回合」原因，提示先停止任务；文案单一来源 `orchestratorSlashBlockMessage`，backend 抛错与渲染层识别共用前缀 `ORCHESTRATOR_SLASH_BLOCK_PREFIX`）。#243（2026-12-21）：拒绝必须**可见且可停留**——普通 error 横幅会被活跃任务的 `agent_start`/`turn_start` 自动清除，而拦截原因在任务收口前一直成立；渲染层对这类拒绝额外落 `slashBlockHint`（composer 上方提示 + 系统通知 + 文字退回输入框），仅在任务终态 run 事件或用户点 × 时退场。同一语义修正：`forceSettle` 合成结算（pi `get_state` 确认非流式）与真实 `agent_settled` 同语义，必须推进编排状态机——旧契约「置 idle 不推进」把任务永远留在非终态，扩展命令被拒到用户手点停止为止（用户实报：模型空闲 15 分钟后 `/goal-resume` 仍被拦），且旧「命令回合 settle 被误认领 → 幻影 handoff」的入口已被活跃判据 fail-closed 堵住，推进后任务到终态、新 prompt 正常 begin 新任务。**「活跃」≠ 仅 status running**：`forceSettle` 自愈会留下「idle + 非终态任务 + taskId 残留」，批准计划→派发执行者的 RPC 窗口也是「idle + dispatching」。判据 = `status!=='idle' || dispatching || (taskId 且任务非终态)`（`orchestratorBlocksSlash`）。若仅按 status 判，残留非终态任务会把命令回合的 `agent_settled` 当作该任务结算 → 凭空派发执行者/复核 handoff（审查 P0，已用 forceSettle 探针复现并补回归用例）。
  - 计划模式：维持**拒绝**（只读研究契约不变，含未知命令 fail-closed）。
- **未知命令**（命令表未命中）：编排**无活跃任务**时原文透传内核按普通文本处理（等同普通输入，正常 begin）；编排**任务活跃**时与扩展命令一样 **fail-closed 拒绝**——命令表可能陈旧（首拉成功但名单不同 / >8s 迟注册，现有只增不减的复检覆盖不到），真扩展命令会被误分为 unknown 而透传插进执行者回合。计划模式仍一律拒绝。
- 渲染层：编排会话无活跃任务时菜单展示全部命令；任务活跃（运行中）时过滤扩展命令；普通会话不过滤。

**已知边界**：命令表陈旧且会话**无活跃任务**时，未入表的真扩展命令仍会被分为 unknown → begin 认领其回合（低概率：connect 拉取 + 8s 复检 + onSlashCommandsEmpty 自愈覆盖绝大多数）。活跃期已 fail-closed 兜住最危险的插入执行者回合路径；idle 陈旧表边界留待命令表新鲜度自愈增强（不在本条范围）。

**验收**：
- 编排无活跃任务发 `/goal …`：原文透传、不新建 taskId、异步起的回合作为普通回合跑完、会话回 idle 后普通输入照常 begin（goal drafting flow）。
- 编排无活跃任务发无回合扩展命令（`/goal-list`）：放行、无任务残留、会话仍 idle（no-turn flow）。
- 编排运行中发扩展命令：拒绝（「编排任务进行中」），不排队不透传；停止后编排不受损。
- **forceSettle 合成结算推进状态机（#243）**：执行者回合丢失 `agent_settled`（fixture `/planwrite` 写清单 + executor handoff 假 running）→ 活跃期扩展命令被拒 → forceSettle 后状态机经 executor-done/review-passed/concluded 跑到 done、`/goal-resume` 正常启动（`tests/pi-backend.test.ts` forceSettle heals 用例；变异验证：stash forceSettle 推进补丁，用例超时必红）。**任务终态后**：无幻影 handoff（prompt_log 无 `/desktop-retry-`）、命令不新建任务、普通文本 begin 新任务（leftover non-terminal 用例已按新契约改写）。**渲染层**：拦截拒绝 → slashBlockHint 可见 + 文字退回 + 通知；`agent_start` 清普通横幅但**不清** hint；终态 run 事件清 hint（`tests/slash-block-hint.browser.cjs`，stash 渲染层补丁必红）。
- **派发窗口（idle + dispatching + 非终态）发扩展命令：拒绝**（dispatching window 用例）。
- **陈旧命令表 + 活跃任务发未入表命令：fail-closed 拒绝**（stale command table 用例）。
- 计划模式：技能放行，扩展/未知命令仍报「计划模式不运行斜杠命令」。
- 渲染层：编排空闲菜单含 `/goal`；运行中只剩 skill/prompt；普通会话不变（`tests/orchestrator-slash.browser.cjs`）。变异验证：还原 begin-skip、把活跃判据退化为仅 status、或移除 unknown fail-closed，对应用例必红。

**状态**：实现与测试通过，待审查 / 发版验收。取代 #236（0.1.67）的「编排一律拒绝扩展命令」语义；2026-12-11 独立审查后把拒绝判据从「运行中」升级为「任务活跃」并补 unknown 活跃期 fail-closed；2026-12-21 #243 补拒绝的可停留反馈 + forceSettle 推进语义修正（同日，本条对应「orchestrator idle with a leftover non-terminal task」回归用例按新契约改写）。

**回归触发**：改 `src/shared/slash-input.ts` 分类/过滤、`backend.ts` 的 `orchestratorBlocksSlash`/`assertPlanSlashAllowed`/prompt() begin-skip/assertResendable 同口径、`PiReplicaApp.tsx` slashCommands memo、fake-pi 命令表与 /goal、/goal-list fixture 时必须同步本条。

### R-collab-09　Orchestrator 编排会话跨重启保持配对与 planner 模型

**需求**：已开启 Orchestrator 编排的会话（经「Orchestrator」菜单启用，或新建时以编排模式创建）在 Desktop 重启后重新打开（预热/选中会话走 `connect({sourceKey})`，不带 `orchestrator` 参数）时，必须自动恢复为编排会话，而不是静默退化为普通会话、显示非 planner 的模型。恢复用的是**当前生效配对**（项目覆盖 > 全局，`projectPairFor`），不用会话旧快照——与 `checkProjectPair` 的「运行中配对必须与当前项目/全局配置一致」契约保持一致。恢复时立即 `applyRole('planner')` 把运行模型切到 planner，会话仍空闲、下一条用户消息才 `begin` 新任务。

**验收标准**：
- 会话开启编排 → 进程重启（同一 index/dataDir 起新 backend 实例，内存状态清空）→ 无 pair `connect({sourceKey})`：返回 `orchestratorPair`（当前生效配对）、`model` 为 planner 模型、`status` 为 idle；随后发任务可正常写清单并推进至 `executing`。
- 用户在编排会话中切回普通模型（退出编排，`model()` 清 orchestrator）→ 落盘标记同步清为 false → 重启重连不再自动挂回编排。
- 普通会话从未开启编排 → 重启重连不自动挂编排。
- 开启后项目/全局配对在设置中被移除（当前无有效配对）→ 重启重连不自动挂编排（不崩溃、不触发 `checkProjectPair` 报错），不伪造「仍在编排」。
- 开启后项目配对被修改 → 重启重挂的是当前项目配对（项目覆盖全局），而非启用时的旧快照。

**状态**：满足（回归测试覆盖，待审查/发版）。实现点：`backend.ts` `launch` 成功落盘 `sessionOrchestrator` 标记、`connect` 重连恢复、`model` 禁用清除、`forkTo` 链尾迁移；`settings-service.ts` `readSessionOrchestratorFlag` / `writeSessionOrchestratorFlag`（`mergeJson` 整文件合并，不被渲染层保存抹掉，值未变不写盘）。

**上游依赖**：无。

**回归触发条件**：改 `connect`/`launch`/`enableOrchestrator`/`model`/`forkTo`/`checkProjectPair`、`projectPairFor` 配对解析或 `desktop-preferences.json` 读写方式时必跑；回归测试在 `tests/pi-backend.test.ts`（5 条重启恢复用例）。

### R-collab-06　编排相位不改写用户的访问模式

**需求**：双模型编排的内部相位（规划/执行/复核/接管）对用户完全透明，**不得改写用户选定的访问模式**。用户实报：内部切「计划模式」会让策略扩展收窄工具表并对扩展工具弹审批，完全访问被静默降级，出现大量权限确认交互。

**验收**：
- 用户未选计划模式（ask/autoEdit/fullAccess）时，整个编排任务期间 mode 控制文件与 run.accessMode 恒等于用户选定的模式；采集整段事件流不得出现 plan。
- 用户自己选计划模式时保留原流程：规划只读 → 用户批准计划 → 按批准的执行权限实施 → 收口回到 plan。
- 规划者的只读纪律由随会话注入的角色守则（ORCHESTRATOR_GUIDANCE，systemPrompt，用户不可见）承担：只读调查、把实施写进清单交执行者、不自己改文件；接管指令时才亲自实施。它是行为约定，不是权限边界。
- 规划相位不再收窄用户工具表（write 等仍在），因此不会连带触发权限审批。

**状态**：已实现，待发版。

**回归触发**：改 backend 的编排相位/权限联动或 ORCHESTRATOR_GUIDANCE 时，运行 tests/orchestrator-integration.test.ts（含「相位不碰非 plan 用户权限」「plan 用户保留批准流程」「纯问答不收窄工具且注入守则」）。

**回归**：tests/orchestrator-integration.test.ts 19 项（真实 bundled pi + 本地双模型）；事件流全量采集 accessMode，瞬时切换也逃不掉。

## 会话协作域（collaboration）

### R-render-09　/skill 命令消息不出现重复气泡，展开全文默认折叠

**需求**：用户发送 `/skill:<name> <正文>` 时，对话区只显示**一条**用户消息——pi 落盘的展开版（技能 chip + 正文），不能同时挂着 Desktop 的原始输入气泡（用户 2026-10-28 反馈）；pi 展开的 `<skill>…</skill>` 全文在任何阶段都默认折叠为一行摘要，点开才可见（用户 2026-11-17 反馈：运行中全文摊开）。

**验收**：
- `confirmSends` 能把 `/skill:` 命令的乐观气泡认领到其展开落盘条目（`<skill name="<名>"` 出现 + 命令后正文完整包含）；不同技能名的展开条目不得误认领。
- 本地发送 `/skill` 后收到已展开的 `message_start(user)`，复用同一条发送记录。确认前后均只显示一个气泡和一个折叠技能标记。真实的第二次同文请求仍独立显示。匹配技能名及标签之后的用户指令，技能说明里出现的例文不能用来认领。
- 认领后标记 `diverged`：气泡渲染落盘的展开版（`技能 · <名>` chip + 正文），不渲染原始命令文本。
- **运行中窗口（received send 未确认）**：pi 推回 `message_start`(user) 展开全文后、历史刷新确认前，乐观渲染分支同样走 `splitUserMeta` 剥离——技能全文折叠为 skill part（`details` 默认收起），用户指令可见，不得把 `<skill>` XML 摊进正文（`tests/pi-send-boundaries.test.ts` received 场景 + `tests/skill-fold-optimistic.browser.cjs` 真实浏览器：chip 存在/无 XML 泄漏/点开全文可见/多拍稳定）。
- 未确认/确认前仍显示原始输入（发送即见的既有行为不变）；无附件场景图片门不拦截。
- 回归：`tests/pi-send-boundaries.test.ts`（认领/分叉标记/渲染不含命令文本/异名不误领/运行中折叠）、`tests/pi-send-boundaries.browser.cjs`（真实浏览器：确认后正文仅出现一次、chip 保留、原始命令文本消失）、`tests/skill-fold-optimistic.browser.cjs`（运行中未确认窗口折叠）。

**状态**：实现与浏览器验证通过，待发版验收。

**回归触发**：改 `confirmSends` 认领匹配、`sentConversationMessages` 乐观/received 渲染分支、pi 侧 skill 展开落盘格式时必须同步本条；编排/计划模式的 `/skill` 放行见 R-collab-08（backend 守卫只分类不改变展开落盘格式，本条渲染路径不变但需随编排场景回归）。

### R-render-12　同一条回复内相邻文本块合并渲染：流式分片不劈开行内 Markdown

**需求**：pi/上游分片可能把一条助手回复落盘成**同一条消息内多个相邻的 `text` content 块**，切点是传输层分片边界、不是段落边界，可能正好落在行内 Markdown 中间——2026-12-11 用户实报：一条回复被切成 `[核对写入` | `顺序](…/IRPCAgencyAccountDayBusinessImpl.java:1279)`，逐块独立解析 Markdown 后一个文件链接只剩两个残片（尾部裸文本 `[核对写入` + 孤行「顺序 + 灰色路径」）。投影层（`historyToMessages` / `liveToMessages`）必须把**同一条助手消息内直接相邻的 text 块合并为一个 part** 后再交给渲染；中间隔着 thinking/toolCall/错误等非文本块的不跨过去合并；**跨消息绝不合并**（两条独立回复是两次独立的模型输出）。

**验收**：
- 真实转录形态（2026-12-11 会话重放）：被劈开的链接合并后完整渲染（链接文字「核对写入顺序」在同一元素内、目标定位到文件）；全文无 `[核对写入` 裸文本、无 `顺序](` 未解析 Markdown。
- `historyToMessages`：同消息相邻 text 块 → 单 part；隔 thinking/toolCall → 不合并（`tests/text-parts.test.ts`）。
- `liveToMessages`：流式累积的相邻 text 块同样合并（流式中与完成后一致）。
- 跨消息守卫：同轮两条独立助手消息在完成态各自成段（不同 `.pi-md`），不粘连。**该不变量在 `npm test` 可检出**：`tests/text-parts.test.ts` 的 render boundary 用例对 `executionTurns(historyToMessages([a,b]))` 断言 assistant turn 的 `answer` 仍是 2 个独立 text part（把合并下移到分段/turn 层的变异会使其变 1 → 红）；浏览器 `tests/adjacent-text-blocks.browser.cjs`（真实 Chromium：PiEntry → historyToMessages → ChatView）做端到端复核。
- 变异验证：去掉投影层合并 → 单测 2 红 + 真实转录 SSR 重放转回断裂态（textParts 2、残片复现）；把合并下移到 segment 层 → render boundary 单测红（审查 P1 已补，此前仅手工 browser 关卡能拦）。

**状态**：实现与浏览器验证通过，待审查 / 发版验收。

**回归触发**：改 `adapter.ts` 投影（`historyToMessages`/`liveToMessages` 的 parts 构建）、`stream-delta.ts` 块拼装（text_start/text_end 语义）、`text-parts.ts` 合并规则时必须同步本条。已知边界：切分源头在 pi/上游 provider（本机经 claude-code-router 的 ccr-opus 实测出现），Desktop 做防御性合并；若上游修正分片，合并逻辑自然不再触发、不得删除守卫。移动端 viewer（`remote-server.ts` 自带 delta 拼装与 HTML 渲染）未做同样合并，如出现同类报告再扩展。

### R-ui-06　首页固定 agent 快捷入口不提供「闲时任务」（名不副实的入口不得出现）

**需求**：新建任务页底部只保留**点击即预填、语义明确**的固定入口：周报总结、报错修复、PPT 制作。2026-12-12 用户要求去掉「闲时任务」——它只是预填一句「低优先级任务，不着急，按下面的描述慢慢做」的提示词，**并不排队、不延后、不改优先级**，容易让人误以为 Desktop 有闲时调度能力；真正的定时/延后执行是「自动化」（`desktop_schedule`，R-automation-*）。原则：快捷入口的文案必须如实描述点击后发生的事。

**验收**：
- `DEFAULT_AGENT_PRESETS` 恰为 `weekly-report / fix-error / ppt` 三项，不含 `idle-task`（`tests/agent-presets.test.ts`）。
- 首页 pill 行真实 Chromium 下恰好 3 个、无「闲时任务」、点击保留入口仍能预填草稿（`tests/home-presets.browser.cjs`，全真实 PiReplicaApp → HomeView 路径）。变异验证：把 idle-task 条目加回，两处用例必红。
- `agentPresets` 无用户自定义生效通道（2026-12-14 程序化核查更正）：main 侧 `preferences()` 读回白名单与 `saveDesktopSettings` 调用点均不透传该键，手工改偏好文件同样不生效——删除缺省项即最终生效，无需迁移逻辑。

**状态**：实现与测试通过，待发版验收。

**回归触发**：改 `src/shared/settings.ts` 的 `DEFAULT_AGENT_PRESETS`、`PiReplicaApp.tsx` 首页 presets 取值、`ChatView` 的 `.pi-home__presets` 渲染时必须同步本条。

### R-session-07　手动压缩结束后会话必须回到空闲（不得假转圈 / 计时永续）

**需求**：手动 `/compact` 是一次原子操作，`compaction_end` 到达即代表内核侧结束。无论压缩成功、失败还是 RPC 超时，会话都必须回到 `idle` 且写入 `timing.endedAt`（用户 2026-11-03 实报：518MB 会话压缩 143 秒后失败，UI 永久停在「已工作 9:55」+ 转圈，停止按钮也解不开）。

**验收**：
- `compaction_start` 把 `status` 置 `running` 后，`compaction_end` 必须收口为 `idle` 并写 `timing.endedAt`——即使没有 `agent_settled`（手动压缩从不发）。
- RPC `compact` 超时时 `settleAfterCompact` 故意不提前收口（避免与内核中仍在跑的压缩并发），此时 `compaction_end` 是唯一兜底点，不得只清 `compacting`。
- 收口后计时条从「已工作 X」切为「用时 X」，不再每秒增长；发送/重试/重载的 guard 不再被挡。
- 排队输入不被误清（`settleAfterCompact` 仅在 `pending === 0 && !queue.length` 时改状态）。
- 回归：`tests/compact-settle.test.ts`（compaction_end 无 agent_settled → idle + endedAt；排队场景不误清）；`tests/compact-command.test.ts` / `compaction-record.test.ts` / `compaction-inline.test.ts` 保持绿。

**状态**：已修复，单测红→绿 + 破坏性验证通过，待发版验收。

**回归触发**：改 `backend.ts` 的 `compaction_start`/`compaction_end` 分支、`settleAfterCompact`、`compact()` 的异常分支；pi 改为手动压缩也发 `agent_settled` 时可简化但不得删除收口。

### R-session-09　停止只取消当前回合：追问队列（含图片）原样保留、不自动发出

**需求**：任务运行中点击停止，用户只想取消**当前这一回合**（例如模型陷入超长递归等待、CCR 卡住）。
此前停止会 `clear_queue + abort` 清空整个追问队列，再把队列**纯文本**回退到输入框——① 想了几小时、
打了一久的排队内容被搅进输入框，截图类附件在这条回退路径上必然丢失（pi 的 `clear_queue` 只回传
文本，图片只存在于 Desktop 侧队列项里）；② 回退还会直接覆盖用户正在输入框里写的新内容（2026-12-15
用户实报）。要求对齐 CLI Ctrl+C 的语义：**只中止当前回合，队列原地保留，等用户指令**。

**验收**：
- 停止（Composer 停止按钮、子代理面板停止）只发一次 `stop(key, true)`：当前回合 abort，追问队列
  （含每项图片）保留在队列面板，状态回 idle；**不**把队列文本回退/拼接进输入框，草稿不被覆盖。
- 保留不等于自动发出：停止后队列项不会自动 prompt；用户可逐条「立即」发送（`queueEdit now` 重发时
  图片随 prompt 重新携带）、取回编辑（`queueRecall`：文字进输入框 + 图片进附件 chips）、删除，
  也可以继续补充新的 prompt。后端 `deferredQueue` 与 `queueImages` 在停止路径不得被清空。
- 通知文案如实：有保留项时说明「N 条追问（含图片）保留在队列中」，不再宣称「已恢复到输入框」。
- 编排配对变更的取消（`pairStop`）沿用同一保留语义；`checkProjectPair` fail-closed 不受影响。
- 回归：`tests/stop-retain-queue.test.ts`（store：retainQueue 传参、草稿不被覆盖、通知文案）、
  `tests/stop-retain-backend.test.ts`（真实 fake-pi：停止后队列含图保留、不自动发、`queueEdit now`
  带图重发单项）、`tests/stop-retain-queue.browser.cjs`（真实 Chromium：队列缩略图在、停止按钮、
  草稿不覆盖、取回带图、立即发出）；`tests/queue-recall-images.test.ts` / `pi-queue-images.test.ts`
  / `queue-row-images.test.ts` 保持绿。

**状态**：已修复，单测 + 真实 Chromium 红→绿，待发版验收。

**回归触发**：改 `adapter.ts` 的 `stop()`、`backend.ts` 的 `stop()/dispatchDeferred/queueEdit`
或队列面板（QueueRow）时同步本条。已知边界：只调整渲染/停止路径，不动队列数据结构与转录顺序。

### R-session-08　扩展命令启动了自己的回合时，输入框不残留已发出的原文

**需求**：pi 对扩展命令（`/goal`、`/plan` 等）执行后统一回 `disposition: handled`，但语义分两种：① 命令把文字吞掉且不产生回合（`/plan` 无参 toggle），文字应退回输入框供修改；② 命令自己 `sendUserMessage` 启动了回合（pi-goal-x 的 `/goal`：把需求写进草稿并开启规划），原文已经是该回合的种子，再退回就是「goal 发出去了，输入框里还留着原文」（用户 2026-11-28 截图实报）。

**验收**：
- `handled` 应答到达时，若本会话当前回合归属就是这次发送（`agent_start` 先于 `handled` 到达），输入框与 store 草稿保持为空，不提示「文字已退回输入框」，计时与乐观气泡保留交给真实回合收口。
- **不依赖事件到达竞速（2026-12-02 用户实报回归）**：pi-goal-x 的 `/goal`、`/sisyphus`、带参 `/goal-tweak` 处理器不 `await sendUserMessage` 就返回，pi 在内部回合 `agent_start` 发出**之前**先回 `disposition: handled`，因此 `agent_start` 通常晚于 `handled` 到达。仅靠 `activeTurn` 判定会在常见时序下把已发出的 `/goal` 退回输入框。改为用命令名确定性识别起草命令（`isTurnStartingGoalCommand`，裸 `/goal-tweak` 与 `-direct` 不算），与竞速判据取 OR，让慢路径与快路径落到同一处理：草稿保持为空、不提示退回。纯函数回归 `tests/pi-composer.test.ts`、store 时序回归 `tests/slash-command-handled.test.ts`（handled 先到、无 agent_start）、真实浏览器 `tests/goal-draft-cleared.browser.cjs`（含同一时序用例）。
- `/goal-list` 与 `/goal-focus` 在完整命令被高亮时按一次 Enter 即执行。当前会话展示插件返回的列表、空目标提示或聚焦结果；多个目标可选择。无附件的命令成功执行后清空输入框。浏览器回归见 `tests/goal-command-feedback.browser.cjs`。
- 其余未启动回合的命令沿用草稿恢复规则：撤乐观气泡与计时，原文与附件退回归属会话的输入框并提示。
- 回归：`tests/slash-command-handled.test.ts`（store 层两种来源）、`tests/goal-draft-cleared.browser.cjs`（真实 Composer：`/goal` 发送后输入框为空，`/plan` 仍退回文字）。

**状态**：已修复，单测与真实浏览器红→绿，待发版验收。

**回归触发**：改 `adapter.ts` 的 `send()` 中 `disposition === 'handled'` 分支；pi 改变扩展命令的 `disposition` 约定，或 pi-goal-x 改变 `/goal` 的启动方式（不再 `sendUserMessage`）时重新判定两种来源。

### R-render-13　运行中最新正文钉在本轮工具列表之后：贴底就能看到模型在说什么

**需求**：模型常在「说了一段话」之后又继续跑工具（收尾校验、下一步检索）。此前活动轮严格按事件
时序渲染，正文排在尾随工具**之前**——工具一多（用户 2026-12-15 实报：26 步）正文就被顶出视口，
贴底跟随的用户只看到工具在滚，感知为「模型没在输出文字」。要求：活动轮里**最新那段正文**显示在
本轮所有过程段之后（贴近输入框），让用户随时看得到模型正在解释什么；更早的叙述保持时序原位。

**验收**：
- 活动轮（`liveTurn`）在其后有过程段时，最后一个含非空正文的 text 段渲染在本轮末尾；同段的
  扩展留痕 / 压缩行 / 错误 / 图片仍留在时序原位（R-render 的时序语义不得移动）。
- 正文只渲染一次：重排不复制、不丢字；下一段正文出现后它接替钉底位，上一段自动回到时序位
  （元素 key 不变，React 只重排 DOM，不重挂载）。
- 钉底不得抢滚动：用户手动上翻阅读时保持阅读位置（沿用既有 `following` 判定）。
- 既有行为不变：整轮折叠 / 还原、运行头唯一计时、重试态组头「用时」、完成态「结论在折叠块之后」。
- 回归：`tests/pi-execution.test.ts`（SSR：钉底顺序 + 留痕原位 + 不重复渲染；无尾随工具时不钉；
  完成态顺序不变）；真实 Chromium `tests/live-answer-position.browser.cjs`（26 步工具场景贴底
  可见性、流式追加归位、上翻不抢滚动、折叠还原、完成态）。

**状态**：已修复，单测红→绿 + 真实浏览器验证通过，待发版验收。

**回归触发**：改 `ChatView.tsx` 的 `TurnArticle` 活动轮分段渲染、`execution.ts` 的 `liveSegments`
分段规则，或改贴底跟随逻辑时必须同步本条。已知边界：只调整渲染顺序，消息落盘与转录顺序不变；
子代理面板复用同一 `TurnArticle`，行为随之生效。

### R-render-11　工作面板宽度上限随窗口宽度，浏览器放得下桌面版网页

**需求**：工作面板（变更/文件/浏览器/辅助对话/会议共用的右侧面板）宽度上限不再写死 700px——1920 宽窗口下面板拖到 700 就到头，桌面版网页（min-width 1000+，如百度）在浏览器 tab 必然横向溢出（用户 2026-11-13 报「浏览器大小不对」）。上限改为 `max(700, 60% 窗口宽)`，随窗口 resize 动态生效；窗口缩小时已保存宽度自动回钳，对话区不被挤没（≤1180px 时 workbench 为绝对定位浮层，不受挤压）。

**验收**：
- 1920×989 视口：拖拽把手可把面板加宽到 1152px（60%），不再是 700。
- 视口缩到 1000：面板宽度自动回钳到保底 700，`localStorage` 持久化值同步。
- 拖拽下限 300 与双击复位行为不变；其余面板（侧栏/子代理/计划/sidecar）上限不变。

**回归**：`tests/panel-width.test.ts`（上限映射）、`tests/workbench-width.browser.cjs`（真实浏览器拖拽越旧上限 + 缩窗回钳）。

**回归触发**：改 `panel-width.ts`、`PiReplicaApp` 的 workbench 宽度接线（`workbenchMax`/resize 监听/回钳 effect）、`ResizeHandle` 的钳制逻辑时必须同步本条。

### R-ui-01　错误提示是输入框上方的小横幅，且会话恢复后自动消失

---

### R-preview-03　Markdown 交付文件在右侧工作台渲染预览，`file://` 链接不再交给系统应用

**需求**：`.md/.markdown/.mdx` 交付文件必须在右侧工作台**渲染预览**（标题/表格/代码块真实排版），支持「预览 / 源码」切换；聊天里的 `file://` 链接默认进入侧栏预览，而不是打开系统默认应用（用户 2026-11-04：「md 文档为什么不能在右侧边栏展示了 点击之后使用的系统默认的工具 这个不对吧，应该做成右侧边栏支持 md 文档查看并且支持预览模式」）。

**验收**：
- 工作台 `files` tab 选中 `.md/.markdown/.mdx` 时**默认渲染预览**（不复用 HTML 的 sandbox iframe——纯文档不执行脚本）。
- 顶部提供「预览 / 源码」二态切换；源码态复用 `FileCodeViewer`（行号 + 语法高亮）。
- 「系统打开」按钮仍保留为可选出口（`openLocalFile`）。
- 聊天里的 `file://` 链接：**有预览通道时默认在侧栏打开**，不调 `openLocalFile`；无通道（无会话 cwd、replica 单独渲染）时退化到 `openLocalFile`，绝不死链。
- `file://` 链接右键菜单提供「在侧栏预览」（默认项）与「用系统默认应用打开」（可选出口）。
- 切换文件时预览/源码态重置为预览。
- 回归：`tests/workbench-markdown-preview.browser.cjs`（默认真实渲染 h1/表格/加粗/代码块、切源码、系统打开可选）、`tests/chat-file-link-preview.browser.cjs`（有通道走侧栏、无通道退化系统应用、右键菜单含外部打开）。

**状态**：实现与真实浏览器验证通过，待发版验收。

**回归触发**：改 `WorkbenchPanel.tsx` 的 files 渲染分支（含 HTML 分支的相邻逻辑）、`ChatView.tsx` 的 `a` 覆写 `file://` 分支与 `OpenFileInPreview` context、`link-menu.ts` 的 `openFileLinkMenu`；新增文档类扩展名时同步本条。

### R-render-10　聊天里的网页链接默认在右侧工作台浏览器打开

**需求**：对话里的 `http(s)` 链接（含工具输出、思考、计划文档等所有走 `ChatMarkdown` 的文本）默认在**右侧工作台浏览器的标签页**里打开，不再直接甩给系统浏览器；右键菜单提供「用系统浏览器打开」作为**可选项**（用户 2026-11-03 定稿：「会话中需要打开访问操作做自动化的都默认在侧边栏打开，点击超链接时默认在侧边栏打开，但是可选：用系统浏览器打开」）。

**验收**：
- 左键点链接：新增一个浏览器标签页（**不**复用/顶掉已有标签，用户选定策略），并自动打开工作台、切到 browser tab。
- 已有工作台开着但停在别的 tab：切到 browser tab，不新增面板。
- 「适应窗口」时，内嵌网页填满地址栏下方的可用视口，并随面板尺寸调整。固定视口仍按预设显示。`tests/browser-viewport.electron.cjs` 在真实 Electron 中核对网页与容器尺寸。
- 右键链接：弹出菜单，含「在侧栏浏览器中打开」（默认项）与「用系统浏览器打开」；点后者才 `window.open`，且不重复进侧栏。
- 兜底：无接收方（`BrowserPanel` 从未挂载、或 replica 单独渲染/测试环境）时退回系统浏览器，链接绝不「点了没反应」。
- 非 `http(s)` 按协议分流：`file://` 交付文件左键走预览通道（有 `onOpenFile` 时进侧栏预览，无通道时退化 `openLocalFile`）；右键弹 `file://` 菜单——「在侧栏预览」（仅有预览通道时）+「用系统默认应用打开」（始终存在）。其他无法解析为本地路径的协议不弹菜单，但仍 `preventDefault`，不留「点了没反应」的死链。
- 回归：`tests/chat-link-sidebar.browser.cjs`（真实浏览器：默认侧栏 / 不走 window.open / 右键菜单存在 / 菜单项走系统浏览器）；`tests/chat-link-click.browser.cjs` 守「无顶层导航」。
- **菜单可读性与样式来源**：外链与 `file://` 两种右键菜单共用 `.pi-linkmenu`，必须挂进 `.pireplica` 子树，且样式规则带 `.pireplica` 前缀——通用 `.pireplica button` 重置（`tokens.css`）会压掉未 scoped 的单类名规则。菜单项内边距 7px 10px、字号 13px、主项字重 500、hover 取 `--pi-bg-hover` 都要真实生效（`604b532` 原版布局本就正常，是宿主变更后才会被重置压掉）。明/暗两套主题下**每个**菜单项真实渲染前景与背景的 WCAG 对比度 ≥ 4.5，且文字颜色随主题变化（604b532 实测基线：明暗均 **1.21:1**，浅字 `rgb(230,234,242)` 压白底 `rgb(255,255,255)`，两套主题同样不可读；修复后亮色 16.8:1 / 暗色 16.1:1）。改菜单宿主、`.pi-linkmenu` 选择器优先级，或新增共用该菜单样式的浮层时必须同步本条；回归 `tests/linkmenu-contrast.browser.cjs`（菜单由 React 渲染的 `.pireplica` 内、经真实 ChatMarkdown 右键打开；逐菜单项对比度 + 宿主 + 布局属性 + hover 规则 + `file://` 菜单；另守“手工插入 React 托管容器的菜单在流式重渲染后存活”与点击项/外部按下/Esc/切视图广播四种收起路径）。

**状态**：实现与真实浏览器验证通过，待发版验收。

**回归触发**：改 `ChatMarkdown` 的 `a` 覆写、`browser-events.ts` 的宿主钩子/事件协议、`BrowserPanel` 的标签页生命周期（含 `WorkbenchPanel` 的 `browserStarted` keep-alive）、`link-menu.ts`；新增非 `http(s)` 协议点击分支时必须同步本条。

### R-render-14　输入框图片粘贴：声明了图片就必须走附件通道，读不到也不能吞内容

**需求**：剪贴板可以同时带 `text/plain` 和图片类型声明，却不给出 `File` 对象。输入框的粘贴处理必须按「剪贴板声明了什么」分流，而不是只看有没有文本——否则「图片 + 文本」会被当成纯文本直接放行，图片整段吞掉（用户 2026-12-25 实报：聊天工具复制的图片时好时坏）。

**验收**：
- 有 `File` 对象：走 `importAttachments`（行为不变）。
- 没有 `File`、但剪贴板声明了图片类型（`image/*` MIME，或 `public.tiff`/`public.png` 等 macOS UTI）或文件 URL 类型（`text/uri-list`/`public.file-url`）：即使同时带 `text/plain` 也必须走 `clipboardAttachments` 读 OS 剪贴板，不得提前返回。
- 纯文本（无图片/文件类型声明）：不 `preventDefault`、不触发任何附件 IPC，保持浏览器默认粘贴。
- 走了附件通道却什么都没读到：此时已 `preventDefault`，必须自己把原文退回输入框（store 与 textarea 都可见），并在声明了图片时给出可见原因；不允许「文本与图片一起凭空消失」。
- 上一次导入未完成时再粘贴：排队顺序处理，不得静默丢弃；归属在粘贴时刻定格，排队期间切会话不得把迟到的导入结果落到新会话。
- 回归：`tests/composer-paste-attachments.browser.cjs`（真实浏览器驱动真实 `PiReplicaApp` 的 `onPaste`，21 项断言；撤修复后 11 项失败）。

**状态**：实现与真实浏览器验证通过，待发版验收。

**回归触发**：改 `PiReplicaApp` 的 `pasteAttachments`/粘贴队列、`CLIPBOARD_IMAGE_TYPE` 类型判定、主进程 `attachments.ts` 的 `clipboardAttachments` 支持的剪贴板格式时必须同步本条。

### R-render-15　会话地图 / 会话内搜索定位：点击必须落到目标轮次，「更早的消息」必须真扩窗

**需求**：会话地图（`sessionOutline`）与全文搜索（`searchSession`）下发裸 entryId；聊天消息以 `history:<entryId>` 为键、assistant 执行轮以 `execution-history:<…>` 为 DOM id。定位必须**先解析所属 turn 再取其 DOM id**（assistant 命中的消息 id 在 DOM 里不存在）；目标在尾部渲染窗口（`TAIL_WINDOW=60`）外或还在盘上时必须自动推进（扩窗 / `onLoadEarlier` 补拉，补拉进行中等待不消费）；切会话判据必须是 `conversationKey`（keep-alive 下唯一能区分「同一会话增长」与「换了会话」的信号），不得用 `turns[0]`（扩窗/补拉都会改它）；有意定位后停止贴底跟随，放弃定位不得关闭跟随（用户 2026-12-26 实报：会话地图筛到章节点击没反应；0.1.80 实测「更早的消息」60→60 无效）。

**验收**：
- 窗口内 user 命中：点击滚到该轮（`history:<entryId>`）。
- 窗口外已载入命中：扩窗覆盖目标后滚到位，且扩窗值恒大于当前窗口（不得同值 bail out 悬挂）。
- 盘上未载入命中：调 `onLoadEarlier` 补拉（补拉进行中等待，≤40 页），到达后扩窗滚到位。
- assistant 命中：落到其执行轮（`execution-history:<boundary>`），不得悬挂。
- 不存在的目标：消费 pendingJump、不调补拉、不悬挂。
- 放弃定位后流式增长仍贴底（自动跟随存活）。
- 「更早的消息」点击真扩窗（60→120），按钮在还有更早历史时保持可用；切会话仍重置尾部窗口。
- 回归：`tests/session-map-jump.browser.cjs`（真实 Chromium，S1–S8；v1 实现上 S6 悬挂超时、S8 跟随被关）。

**状态**：实现与真实浏览器验证通过，待发版验收。

**回归触发**：改 `ChatView` 的 pendingJump effect / `jump()` / `toMsgId` / renderLimit 重置判据（`limitEpochRef`）、`execution.ts` 的 turn id/messageIds 形态、`session-index.ts` 的 outline entryId 形态时必须同步本条。

### R-ui-01　错误提示是输入框上方的小横幅，且会话恢复后自动消失

**需求**：错误提示不得使用高饱和「大红横幅」且不得依赖手点关闭（用户 2026-10-28 反馈「很 low、必须要手点才消失、应该能自动恢复」）。形态：输入框上方的低对比小横幅；会话恢复（`agent_start` / `compaction_end` / `turn_start`）时同会话错误自动清除，手点关闭保留为兜底。

**验收**：
- `.pi-banner--error` 为紧凑小横幅：字号 ≤13px、上下内边距 ≤8px、总高度 <40px，背景低饱和（非纯红底）。
- 渲染位置在输入框（composer）上方；`role="alert"` 保留（可访问性）。
- 自动清除按会话隔离：`errorKey` 等于该会话 key 才清；其他会话错误不受影响。
- 手动 `dismissError` 仍可用（兜底，例如无 run 的全局性错误）。
- 回归：`tests/error-banner-autoclear.test.ts`（三类恢复事件清除/跨会话隔离/手点兜底/失败仍写 error）、`tests/soft-error-banner.browser.cjs`（真实浏览器：小横幅样式与位置、`agent_start` 自动消失、手点关闭可用）。

**状态**：实现与浏览器验证通过，待发版验收。

**回归触发**：改 `replica-app.css` 的 `.pi-banner--error`、`PiReplicaApp` 横幅渲染位置、adapter 的 error 清除条件时必须同步本条。

---

### R-collab-01　跨会话交接：投递到目标项目的既有会话

**需求**：会话 A 可通过 `desktop_handoff` 把自包含的排查/任务上下文投递给**另一个项目**的既有会话 B——项目级记忆/MCP/权限随 B 的项目隔离，不新建孤立会话、不把内容灌进 A。默认目标 = 目标项目下未归档、非副驾、Desktop 自建的最近活跃会话（已连接的活跃 run 优先）；也可显式指定 sessionKey。

**验收**：
- B 空闲：立即以一个带交接信头的 user 回合开始；B 运行中：按 followUp 排队，不打断当前回合；B 未连接：按其记忆的访问模式重连后投递。
- 已归档、副驾、其他项目、超限会话不得被默认选中；目标与源会话相同必须拒绝（防自触发循环）。
- 幂等键去重：同键重试/并发只投递一次，失败后允许同键重试。
- 目标不存在/项目目录无效/消息超长时返回明确错误，不静默新建会话。
- 可先用 action=list 查询项目候选及连接状态。

**状态**：部分满足。

- Desktop → Desktop：满足（由 `session_handoff` 经保留通道 `desktop-handoff` 交给主进程桥完成；v0.1.40 起不再有独立的 `desktop_handoff` 工具）。
- **TUI ↔ TUI / TUI ↔ GUI**：满足（v0.1.39 起 `extensions/session-handoff/` 可移植插件，GUI 与 TUI 共用同一实现；目标会话忙碌时排队，不打断当前回合）。Desktop 侧由 backend 随会话加载该插件，目标未连接时经 `PI_DESKTOP_HANDOFF_BRIDGE=1` 复用主进程桥重连续聊会话；纯 TUI 场景不设该 env，只走本机活跃会话互通。
- **单一工具入口**（v0.1.40，2026-10-29）：满足。旧的 `extensions/desktop-handoff/`（56 行、只注册 `desktop_handoff` 一个 tool）已删除，其能力是 `session_handoff` 的严格子集。关键约束：桥的开关 `PI_DESKTOP_HANDOFF_BRIDGE` 只能依赖 `session_handoff` 自身是否加载，**不得再引入第二个扩展作为与条件**——否则那个扩展一旦移除，Desktop 的断线重连会静默失效且无任何报错。

**回归触发**：改 `handoff-bridge.ts`、`extensions/session-handoff/`、backend 的 `desktop-handoff` 拦截与扩展加载、`PI_DESKTOP_HANDOFF_BRIDGE` 注入条件、打包 extraResources。测试：`tests/handoff-bridge.test.ts`（含「桥开关不得依赖第二个扩展」与「不再随包分发重复工具」两条回归）、`tests/session-handoff-plugin.test.ts`、`tests/session-handoff-transport.test.ts`、`tests/session-handoff-real-process.test.ts`（真实 pi 进程断言工具进入 active 集合并发布可发现描述符）。

**回归触发**：改 `handoff-bridge.ts`、backend 的 `desktop-handoff` 拦截与扩展加载、打包 extraResources。测试：`tests/handoff-bridge.test.ts`。

### R-collab-02　远控页不渲染内部协议通道，死卡片不得关不掉

**需求**：手机端远程控制页只展示**面向用户的**交互。`desktop-handoff`、`desktop-automation` 是主进程程序化应答的保留通道（`backend.ts` 对这两个 title 提前 return，从不发给桌面端 UI），其 `placeholder` 装的是内部 JSON 协议，不是给用户看的文字。

**验收**：
- 内部通道请求**不得**在远控页渲染成弹窗（用户 2026-10-28 反馈：每个项目进去都弹「需要你的确认」+ 空白输入框，与项目无关，由模型调用 `desktop_handoff`/`desktop_schedule` 触发）。
- 选取待渲染 dialog 时跳过内部通道，而不是让它占位——同会话同时存在内部通道与真实审批时，真实审批必须照常显示。
- `desktop-ask`（`title === 'desktop-ask'`）仍是合法用户交互，走 `renderAsk` 分支，不受影响。
- 应答失败且桌面端权威快照已无该 id（他端已处理或已过期）时：**明确告知后消失**，不得留死卡片让用户重复点击一个永不可能成功的操作。
- 回归：`tests/remote-server.test.ts`（内部通道守卫位置与声明、死卡片措辞）、真实浏览器（内部通道 + 真实审批共存时只渲染后者，且无 `input` 泄漏）。

**状态**：已修复，单测 + 真实浏览器验证通过，待发版验收。

**回归触发**：改 `remote-server.ts` 的 `renderDialog`/`respondDialog`/`seedDialogs`、`PiUiRequest` 的 `title` 约定、backend 对保留通道的提前 return 清单；新增任何 `ctx.ui.input` 保留通道时必须同步此处。

**补 2026-11-02（第三类泄漏：桥接失败的原生 ask 请求）**：除两个保留通道外，第三方 ask 插件的**原生问卷请求**也是内部协议。装了 `rpiv-ask-user-question` 时 `run.thirdPartyAsk` 为真，`bridgeAskUiRequest` 需要配套的 `tool_execution_start`（`run.pendingAskArgs`）才能合成 `desktop-ask` 卡片；用户 2026-11-02 实测 CCR 会话反复弹「需要你的确认」+ 空白框——根因就是 Desktop 没收到配套 start，`stash` 为空，桥接返回 false 后请求落进通用 dialogs 并原样 emit 到手机端。
- 验收补充：**无 stash 且形态上是原生问卷自由文本收尾（`title` 形如 `<问题>\nType your answer:`）时，必须取消并给插件答复，不得进 dialogs、不得 emit 原样 UI**。
- 边界（刻意保守，防吞真实交互）：带 `options` 的 `select` **不取消**——超大问卷（问题/选项数超桥接上限）本来就要原样透传给用户；`title` 带 `desktop-` 前缀的保留通道不归此判据；认不出的一律走通用对话框。
- 回归：`tests/pi-rpc.test.ts`「unbridged native input must not leak to viewers」（断言无 `ui` emit、`pendingDialogs` 为空、发出 `ui-resolved` 与 cancelled 应答；改坏即红）。

### R-collab-03　本机 Antigravity 子代理：优先走官方 ACP，失败回退 Pi 子代理

**需求**：设置「子代理」页新增开关（默认关）。打开后，**未显式指定 agent** 的子代理任务先交本机 Antigravity CLI（`agy acp`，官方 ACP 接口）执行；只有基础设施失败才用 Pi 子代理重跑同一任务。动机：agy 不支持代理，但它自带订阅通道，适合承担独立工作。

**合规边界（用户 2026-12-02 明示，硬约束）**：只调用官方支持的 ACP / 无头接口；**不修改 harness 或二进制、不调内部 API、不做账号池**。登录态完全由 CLI 自己管理：Desktop **不发起登录**（不跑 `agy acp --login`、不发 ACP `authenticate`）、不读取/保存任何凭据、不改写端点。认证失败按「不可用」回退，绝不代替用户授权。

**验收**：
- 开关默认关闭，持久化且读写对称（保存载荷只含 `agySubagents`）；未检测到 agy 时给出安装提示，开关仍可保存（任务直接走 Pi 子代理）。保存失败不得乐观置为选中。
- 路由确定性（不靠提示词）：`tool_call` 钩子只改写「未显式指定 agent」的单子代理调用；**显式点名的 agent（含 worker/delegate 等通用角色）一律尊重原选择**；workflow / 管理动作 / plan 模式不路由。
- 回退四类：不可用（CLI 缺失）、启动失败（含 `Authentication required`）、非零退出、超时 → 用 Pi 子代理重跑同一任务，输出明示「已回退到 Pi 子代理」及原因。**正常完成不回退**（含模型内容级拒绝、token 上限）；**用户停止/中断不重试**。
- 权限映射按会话当前访问模式：fullAccess 自动批准；ask 弹桌面审批卡片；autoEdit 只放行**真实路径**位于工作目录内的编辑（符号链接指向区外一律审批）与只读类，执行命令/目录外/无位置写操作要审批；plan 拒绝写。只选一次性选项，**不代替用户做「始终允许」**。桥不可达/令牌不符/UI 异常一律 fail-closed 拒绝。
- 停止/超时真正终止 agy 进程树（发 `session/cancel` 后整组终止：POSIX 进程组 / Windows taskkill /T，覆盖 agent 自己拉起的孙进程）；SIGTERM 后 runner 与其 agy 子进程均无残留（按本进程树 PID 核对，不用全局进程名匹配）。
- **取消通知必须有机会被 agent 处理**：`session/cancel` 写出后不得立刻 SIGTERM——agent 正在执行工具调用时事件循环被占用，读不到那一行就被杀，无法做自己的清理（取消子任务/释放资源）。发出取消的路径（用户停止、超时）给 agent 一个宽限期（400ms）再发 SIGTERM，SIGKILL 硬兜底仍在（宽限期 +200ms）；未发出取消的失败路径不变（立即终止，不拖慢）。退出码必须仍为指定值（timeout=13 / cancelled=11），不得因 handle 全部 unref 而自然退出 0。
- **跨平台启动**：profile 一律 `command: <runtime node>` + `args: [<runner>]`（node 在 Windows 为 node.exe），不依赖 `.cjs` 的 shebang/可执行位或 PATH 上的外部 node；含空格/反斜杠路径按 YAML 双引号标量输出。
- 回退子代理仍走 pi-subagents 原生 runner，保留其审批、隔离、转录与取消语义（不得用裸 `pi -p` 冒充）。
- **面板可见性**：external-cli 子代理没有 pi 会话文件，转录必须投影 runner 留存日志（工具步/权限裁决/回合结束/超时/取消/失败原因），不得显示空子会话；投影走与子会话尾读同一读纪律（受信 async 根包含性、拒绝符号链接祖先、`O_NOFOLLOW`、fd 身份校验、体积上限），未知/畸形日志行一律跳过不推测。

**回归**：`tests/agy-acp.test.ts`（路由/权限/失败分类纯函数 21 项）、`tests/agy-acp-runner.test.ts`（假 ACP 进程驱动真实 runner：成功/拒绝/缺 CLI/认证失败/会话错误/回合失败/超时取消/权限允许拒绝/无桥 fail-closed/SIGTERM 取消，11 项）、`tests/agy-routing.test.ts`（随包扩展 7 项）、`tests/agy-service.test.ts`（profile 自愈/不覆盖用户同名 agent/CLI 探测/审批桥 14 项）、`tests/agy-fallback-workflow.test.ts`（四类失败回退 + 正常/停止不回退，9 项）、`tests/agy-child-log.test.ts`（面板日志投影：进度/权限/终态/超时取消/无日志保留原错误/畸形跳过/符号链接越界拒读，6 项；反向验证禁用投影 4 红）、`tests/agy-settings.browser.cjs`（真实 Chromium：开关默认关/读写对称/未安装提示/保存失败不乐观/审批卡片允许拒绝回桥；反向验证改成乐观更新即红）。

**回归（2026-12-03 审计整改补充）**：tests/agy-acp.test.ts 增 symlink 越权用例（工作区内符号链接指向区外的编辑必须走审批，realPathSafe 逐级回退解析）；tests/agy-acp-runner.test.ts 增消息块落日志用例；tests/agy-child-log.test.ts 增消息聚合（流式文本成一条、上限保尾）与真实中段快照用例；tests/agy-process-tree.test.ts 增进程组终止用例（agent 孙进程不残留）。

**回归（2026-12-10 发版阻塞修复）**：tests/agy-acp-runner.test.ts 的停止类用例改为确定性触发（fake agent 收到 `session/prompt` 后写 ready 标记，测试等到标记再发信号），不再用「固定 600ms 后假定握手已完成」（负载下会 ENOENT 假红，已在 v0.1.66/v0.1.67 基线复现）；新增「握手前停止不发 prompt」与「agent 忙等 300ms 时仍能先处理 cancel 再被终止」（`FAKE_ACP_BUSY_MS`）两条守卫；变异验证：去掉宽限期（回到立即 SIGTERM）→ 后者必红。

**回归（2026-12-02 复核补充）**：`tests/agy-fallback-e2e.test.ts`（真实 runner 四类退出码 10/11/12/13 → 真实 workflow 回退判定，6 项）、`tests/agy-process-tree.test.ts`（SIGTERM 后本进程树无残留）、`agy-service.test.ts` 增跨平台启动契约（node+args 数组、含空格路径引号、autoEdit 目录外编辑走审批）、`agy-child-log.test.ts` 增真实 runner 进程 stderr → 面板投影链路。

**状态**：实现完成，单测 + 真实浏览器 + 真实 runner 进程级验证通过；**真实 agy 冒烟已完成（2026-12-03）**：真实 ACP 会话完成独立小任务、CLI 级 E2E（真实 pi 会话→隐式委托→扩展改写→agy-headless 工件→答案回传）、四类失败真实 E2E 回退（真 Pi worker 重跑同一任务、结果明示回退与原因）、显式 agent 真实 E2E 原路径、运行中/完成后的真实面板转录投影（生产函数 + 真实会话数据）。证据：/tmp/agy-smoke-proof/EVIDENCE.md。待发版验收。

**验证边界（勿把契约验证误读为真机验证）**：
- 已实测：回退四类失败（真实 runner 进程退出码 + **CLI 级真实 E2E**：真实 pi 会话中四类失败→真 Pi worker 重跑同一任务→结果明示回退与原因；变异跳过回退即任务失败，红→绿）、进程树清理（含 agent 拉起的孙进程，POSIX 进程组 + Windows taskkill /T）、权限桥三模式、runner→日志→面板投影（含真实运行中/完成后投影探针）、设置开关（真实 Chromium）、显式 agent 路由（真实 E2E：code-reviewer 工件、无 agy 改写、答案回传）。
- 面板实时转录/最终答案：runner 逐块落 agent_message_chunk 文本，投影聚合成一条流式文本（上限 8000 字符保尾部），运行中即可见部分文本、完成后见最终答案与回合结束；真实中段快照（含 agent_thought_chunk 等真实 update 类型）已固化为回归用例。
- 仅契约/文本验证、**未真机实测**：① Windows 启动——只断言 profile 文本形态（node.exe+args+YAML 引号）与 node 可启动该 .cjs，无真 Windows 机器启动，backend→profile 的 env.executable 装配靠代码审阅；② 整机打包 GUI 端到端——「打包后的 Desktop GUI 发起委托→面板显示」未跑（开发约束：不干扰正在运行的 app）；已用「真实 pi 会话 + 真实 agy + 生产取数/投影代码」在 CLI 层等效验证同一链路，GUI 装配差异由单测/浏览器测试覆盖。

**回归触发**：改 `extensions/desktop-agy/*`（runner/路由/workflow）、`src/main/pi/agy-service.ts`、`src/shared/agy-acp.ts`、backend 的 agy 注入分支、`agySubagents` 偏好读写；上游 ACP 权限选项语义或 `agy acp` 认证行为变化。

### R-collab-07　本机 Antigravity 额度可在设置中查询

**需求**：用户可以在「设置 → 子代理」查看本机 Antigravity CLI 当前登录账号的额度，便于安排子代理任务。

**验收**：
- 用户点击「查询额度」或「刷新额度」后调用本机 `agy usage --json`，子代理偏好开关不影响查询。登录由 CLI 管理。
- 按模型组及额度周期显示剩余比例和本地重置时间。保留真实的 0%，忽略缺失或无效的重置时间，展示查询时间。
- CLI 未安装、版本过旧、未登录、超时、无额度和查询失败时提供相应提示。失败的刷新清除旧额度。并发请求合并，查询结果仅在页面内展示。

**状态**：已实现，待发版。依赖 Antigravity CLI 1.5.22 或更新版本。

**回归触发**：修改 agy CLI 查询、额度 JSON、设置卡或 IPC 时，运行 `tests/agy-usage.test.ts`、`tests/agy-usage.browser.cjs` 和 `tests/ipc-channel-alignment.test.ts`。

### R-remote-01　远控配对用短时效配对码，不靠长驻 token 二维码

**需求**：LAN 远控的手机接入凭证改为「6 位数字配对码（120s TTL、一次性）→ 换 12h 短时效 session」，避免 URL 里长驻 32 位 hex token（= 永久钥匙）。配对码在 `POST /api/pair` 鉴权前拦截验证；5 次失败锁 5 分钟；比较用 `timingSafeEqual` 定长比较。长期 token 仅迁移期保留。

**验收**：
- 配对码 120s 过期、用后即焚、重启换新；过期/错码/重放均拒绝且计入失败锁定。
- session 12h TTL 过期即删；`authorize()` 同时认 session 与长期 token（迁移期）。
- 回归：`tests/remote-pairing.test.ts`（7 条：过期/错码/重放/锁定/timingSafe）。

**状态**：已实现，随远程隧道 PR 发版。

**回归触发**：改 `remote-server.ts` 的 `rotatePairingCode`/`authorize`/`/api/pair` 路由、session TTL 常量；改远控二维码 payload 结构。

### R-remote-02　公网隧道：桌面主动外连 relay，终端侧只需「地址 + key」

**需求**：不在同一局域网也能手机/终端远程控制。拓扑对齐 ZCode Relay V2：桌面（device）主动外连 relay WSS（零入站端口，NAT 后可用），终端（terminal）也连 relay，relay 只按 sid 双向转发 JSON 帧、不解析 payload。韧性对齐 Harness：未知帧明确回 `WRONG_PARAM` 不静默；relay URL 拒绝内嵌凭据；能力外请求 fail-closed。relay 用 Go 独立仓库（`xiaoliu10/pi-tunnel-relay`，端口 8443）。

**验收**：
- 身份链：`POST /device` 注册 → `POST /token` 一次性 token（60s TTL、22 字符 base64url、原子消费不可重放）→ WS upgrade；token 重放拒绝。
- 心跳 5s±1s；15s 无任何帧视为断线，指数退避重连（含重新注册）；同 sid 新连接踢旧（KICKED）。
- 单帧上限 1MiB，超限断连；relay 不持业务状态（重启不丢消息是预期行为，客户端有重试）。
- 桌面侧 `tunnel-client.ts`：terminal 的 HTTP 请求帧还原为对本地 remote-server 的调用（带 `Authorization: Bearer`），响应/事件封 data 帧回传；`relayFetch`/`fetchImpl` 分离注入（两者不得共用一个注入口，否则测试里 relay 与本地 mock 互相污染）。
- relay key 经 Electron safeStorage 加密落盘（`tunnel.json`），永不明文；保存后输入框清空。
- 设置 → 远程控制页新增「公网隧道」卡：只填 relay 地址 + key 两个字段；状态徽标（未开启/连接中/等待终端/已接入/失败重试）；启用时自动拉起 LAN remote-server（隧道转发目标是它）。
- 回归：`pi-tunnel-relay` Go 测试 3 条（注册/token/握手、配对双向透传、超限断连）；`tests/tunnel-client.test.ts` 4 条；`tests/tunnel-e2e.test.ts`（真 Go relay 进程 + 真 WS + 假 terminal 端到端）；`tests/tunnel-ui.browser.cjs`（真实浏览器：卡片渲染/保存/开关闭环/状态徽标）。

**边界（明确不做）**：不做端到端加密（ZCode/Harness 均不做，靠 WSS + 预共享 key + 一次性 token）；relay 不做多 terminal 隔离（单人自托管场景）；`docs/design/remote-tunnel.md` §5 记录了完整盲区。

**可见性口径（2026-11-02 补，2026-11-10 扩）**：手机端会话列表必须与桌面侧栏一致。过滤只看**真 subagent 标记**（`subagentOf`，索引从嵌套布局 `…/<主会话>/<childId>/run-N/session.jsonl` 推断）与副驾 `sidecarOf`；**`parentSession`（pi 的分支/fork 语义，编辑重发/compact/fork）不参与过滤**——混同会把用户正在用的会话从手机端与侧栏一起抹掉（实测 VE 会话）。
**2026-11-10 回归（用户实测）**：pi-subagents 子会话的 header 同样带 `parentSession`（pi 的 branched-session 语义），v0.1.41–0.1.47 里 header 优先抹掉 `subagentOf`，数百个内部子会话（`subagent-code-reviewer-…` 等）漏进侧栏/远控成为假项目。修复后：嵌套布局是身份证据，无条件标 `subagentOf`，header 只保留 `parentSession` 的展示语义；推断同时逐级查「同名兄弟 .jsonl」覆盖 CLI 项目目录布局（`<sessions>/--项目--/<主会话>/<childId>/run-N/`）。顶层带 header `parentSession` 的用户分支会话不受影响。回归：`tests/remote-visibility.test.ts`、`tests/project-order.test.ts`、`tests/remote-server.test.ts`、`tests/nested-subagent-session.test.ts`（含 2026-11-10 新增 3 条，修前红）。
**2026-11-15 回归（用户实测）**：侧栏删除主会话只删 `.jsonl` 文件、不碰同名子目录，宿主文件被删后孤儿子会话推断失败又成批漏进侧栏（同一 ashare 宿主目录下 4 条 `subagent-code-reviewer-…`，属 #196 第二变体）。修复后：推断回退到上溯途中第一个「紧邻子目录含 run-N/ 层」的孤儿宿主候选（pi-subagents 专属指纹），孤儿子会话保持隐藏、`parentSession` 指向已删除的宿主路径；无 run-N 的普通孤儿目录仍可见（不误标口径不变）；冷启动快照首帧短暂可见后由 `coldRescan` 修正并回写快照。已对真实会话目录验证（孤儿子会话全标记、顶层零误标）。回归：`tests/nested-subagent-session.test.ts`（新增孤儿 run-N 用例，修前红）。

**状态**：已实现（含 Go relay 仓库），随远程隧道 PR 发版；ECS 部署后需真机验证。

**回归触发**：改 `tunnel-client.ts` 帧协议、`tunnel-service.ts` 存储结构（keyEncrypted 语义）、`pi-tunnel-relay` 契约（路由/token 形状）；改 `remote-server.ts` 的 `lanEndpoint`。

- **错误必须可见（2026-11-11 补充）**：client 每次连接尝试失败（注册 401「relay key 被拒绝」、网络失败等）的原因必须透出到 `status.error`（状态徽标旁详情），不得停留在「连接 relay 中」零反馈——relay 11-01 重部署换 key 后，Desktop 端 key 失效被静默吞掉 3 天。回归：`tests/tunnel-service-startup.test.ts`（注册 401 → status.error 含「relay key」）。
- **恢复后错误必须消失（2026-11-22 补充）**：重连成功进入 `waiting`/`paired`（徽标「已连 relay，等待终端」/「已接入」）时，上一次 attempt 的错误详情必须清除，不得让状态徽标与陈旧错误同时挂着（用户实报：网络瞬断的 `fetch failed` 在重连成功后残留）。与模型错误展示同一口径：只显示未恢复的失败，确认恢复即隐藏。回归：`tests/tunnel-service-startup.test.ts`（首次 fetch 失败 → 重连 → waiting 且 status.error 为空，修前红）。

### R-remote-03　移动端项目列表：有运行中任务的项目置顶

**需求**：远控页项目卡片列表不能只按最近更新时间排序。任一会话 `running`/`starting` 的项目必须置顶（live 内部仍按最近更新排序），其余项目保持原口径；SSE run 状态变化后列表实时重排，状态徽标/高亮逻辑不变。

**验收**：
- 更新的空闲项目不能压过正在运行的项目；`starting` 与 `running` 同等置顶。
- SSE 从 idle→running 后无需手动刷新即重排；回到 idle 后按最近更新时间归位。
- 回归：`tests/remote-projects-live-order.browser.cjs`（真实浏览器加载 `viewerPage()` fixture，mock transport，断言初始置顶 + SSE 实时重排 + live 徽标）；`tests/remote-server.test.ts` fixture 字节一致性守卫（改坏即红）。

**状态**：已实现，真实浏览器红→绿验证通过，待发版验收。

**回归触发**：改 `remote-server.ts` 内嵌 viewer 的 `projects()`/`renderProjects()`/SSE `run` 事件处理；改 run status 枚举或 live 口径（`running`/`starting`）时必须同步此处。

---

## 会议域（meeting）

### R-meeting-01　会议录音分段持久化，缺段不被伪装成完整纪要

**需求**：工作台新增「会议」tab，用户显式点击开始后只采集本机麦克风；renderer 按“完整 MediaRecorder 生命周期”切段（默认 5 分钟，上限 5 分 20 秒，总上限 8 小时），每段先落盘再交给主进程 ASR 队列（并发 2）。主进程维护 manifest/覆盖统计；纪要只能由已转写段生成，failed/missing 段在“待澄清”中明示，不臆测内容。普通输入框 5 分钟语音不变。

**验收**：
- `clientSegmentId` 幂等：重复 ACK 不重复落盘、不重复转写；音频先写盘再进入队列。
- IPC/事件快照可 structuredClone：`timers`/`inflight` 是调度私有，不出主进程边界。
- 应用重启后残留 recording/paused 与 queued/transcribing 恢复为 processing 并从已落盘音频重排队列；recorder 不复活，用户重开新会议。
- ASR 错误分 transient（network/rate_limited/timeout/provider，120s 时间预算重试）与 terminal（auth/bad_request/too_large，不自动重试）；终态 failed 保留音频，可手动重试。
- 覆盖口径：done 计 transcribed，empty 计 empty，failed/missing 计 missing；停止后队列耗尽才 ready；pending retry timer 存在时不提前 ready。
- UI 停止必须等全部 pending persistence（WAV 转码 + append）完成再 meetingStop；录音中禁止切换/删除会议，设备错误 fail-closed 停止采集。
- 录音开始前必须披露音频会上传到已配置 ASR 提供商、纪要会调用模型提供商；本机存储提供删除入口。
- 纪要 map-reduce 按 segmentIds 分块，map/reduce prompt 要求引用来源；owner 无法确认时为 null；最终 Markdown 可导出。
- 工作台会议 tab 打开后 keep-alive：切 tab/收起面板不停止采集；停止后不再生成 recorder；浏览器 mock 回归验证分段 WAV 上传与停止。
- 回归：`tests/meeting-service.test.ts`（落盘/幂等/重试/覆盖/纪要/IPC 可序列化/重启恢复）、`tests/meeting-minutes.test.ts`（分块/prompt/overlap 来源）、`tests/meeting-panel.browser.cjs`（真实浏览器 mock 采集/慢段停止 drain/入口）。

**状态**：已随 v0.1.46 发版（PR #191）；真实 ASR/纪要模型、真机 sleep/wake 仍需用户配置后手工验证。

**回归触发**：改 `meeting-service.ts` 状态机/覆盖口径、`meeting-minutes.ts` 分块/prompt、`MeetingPanel.tsx` 采集生命周期、`shared/meeting.ts` 契约、`voice-service.ts` 转写超时。

---

## 更新域（update）

### R-update-01　自动换包不得损坏正在使用的旧版本；解压只在独立暂存目录进行

**需求**：应用内更新（mac 自动换包）失败时，磁盘上正在运行的旧版本必须一个字节都不变；解压必须发生在与旧包隔离的暂存目录，换包前先校验新包结构完整，换位失败回滚旧包。

**背景（2026-11-08 实机事故）**：0.1.46 自动更新弹「更新失败」，伴随 `ENOTDIR: not a directory, rmdir '…/PI Desktop.app.update-old/Contents/Resources/app.asar'`。旧实现把更新 zip **直接解到 `dirname(bundle)`**——也就是正在使用的 `release/mac-arm64/`；ditto 的目录合并一旦发生错误（权限、校验、磁盘、压缩流异常），错误就地发生在现役旧包里，本机实测旧包被删到只剩 `Contents/Resources`（758MB → 493MB）。同时旧工作目录命名不匹配启动清理的前缀，残留无人清理。

**验收**：
- 解压在系统临时目录的独立暂存目录完成（`os.tmpdir()`），**绝不落在 bundle 父目录内**；解压失败时旧包目录列表与内容完全不变，且不产生 `.update-old`。
- 解压失败必须抛出可读的「解压更新包失败（旧版本未受影响）：<ditto 首行>」，不再把原始 errno 直接甩给用户。
- 换包前校验新包结构：缺 `Contents/Info.plist` 或缺 `Contents/MacOS` 可执行文件 → 判为不完整包，拒绝换包并保留旧包。
- 换位失败回滚旧包（既有行为）；旧包挪走用原子 rename。
- 启动清理同时清掉历史版本在 bundle 父目录留下的 `.pi-update-work-*` 残留。
- **残留清理是 best-effort（2026-12-08 实报复发）**：换包前/启动清理删旧残留本身抛错（ENOTDIR、EPERM、被占用等）时，绝不能让换包失败——残留删不掉就用带时间戳的唯一后缀绕开（rename 到 `.update-old-<ts>`），换包照常完成；带时间戳变体由下次启动清理兜底；回滚路径同样按暂存名还原。
- 失败弹窗提供「打开 release 页」按钮（有可用 release url 时），不必只能关闭。
- 回归：`tests/update-swap-isolation.test.ts`（解压错误不碰旧包、不完整包拒绝、暂存不在旧包目录、残留清理）、`tests/update-apply.test.ts`（正常换位/无 bundle/回滚/旧包残留/残留删除失败不阻断换包/时间戳变体清理）。

**状态**：本 PR 修复，待发版验收。

**回归触发**：改 `update-apply.ts` 的解压目标、暂存目录位置、完整性校验、换位/回滚顺序、残留清理（removeResidueBestEffort / 绕冲突重命名 / cleanupOldBundle 前缀匹配）；改 `index.ts` 的 `updateApply` 流程或 `cleanupOldBundle`/`cleanupSwapResidue` 调用点；升级 Electron 或 macOS 时重跑 `tests/update-swap-isolation.test.ts`（ditto 行为随系统变化）。破坏性验证：把 removeResidueBestEffort 换回裸 rmSync，「残留删除失败不阻断换包」必须转红。

---

## 打包与系统权限域（packaging）

### R-packaging-01　打包产物声明 macOS 用途键：缺 `NSAppleEventsUsageDescription` 即回归

**需求**：打包产物的 Info.plist 必须声明代码运行时实际会触发的 macOS 用途键。computer-use MCP 的客户端由 pi 进程派生、责任进程是宿主 app——缺 `NSAppleEventsUsageDescription` 时 macOS 直接拒绝发起 AppleEvents 授权请求（tccd 日志：`Refusing TCCAccessRequestIndirect for service kTCCServiceAppleEvents … without NSAppleEventsUsageDescription key`），连授权弹窗都不出现，computer-use 的所有调用在应用会话引导阶段报 `bootstrapTimedOut`（用户 2026-12-26 实证；同服务在 ChatGPT.app 内可用，因其宿主声明了该键）。

**验收**：
- `package.json` 的 `build.mac.extendInfo` 含非空 `NSAppleEventsUsageDescription`。
- 打包产物（`electron-builder --dir` 后的 `Info.plist`）实含该键；麦克风键不被挤掉。
- 回归：`tests/pi-build-config.test.ts`「declares AppleEvents usage」（缺键时失败，报 `expected 'undefined' to be 'string'`）。

**状态**：本 PR 修复，待发版验收；产物带键后用户仍需在系统设置允许「自动化」（截图另需屏幕录制），后台不抢焦点的实测需在打通后单独做（PR #254 未包含）。

**回归触发**：改 `build.mac.extendInfo`、`before-pack.cjs`/`after-pack.cjs` 对 Info.plist 的改写逻辑时必须同步本条；新增其他用途键（屏幕录制、辅助功能等）时同样逐键补断言。

---

## 升级回归总表

升级 pi / pi-subagents / CCR / Electron 前，按下表核对相关需求：

| 升级项 | 必须回归的需求 | 原因 |
|---|---|---|
| pi-subagents | R-subagent-02, R-subagent-01, R-remote-02 | async 路径 status/sessionFile 形态可能变；子会话 header 是否带 parentSession 会影响会话列表可见性口径 |
| pi 内核（fork/会话条目） | R-sidecar-01 | message 条目形状、parentId 链/branch 语义、--append-system-prompt |
| pi 内核 | R-model-01, R-model-03, R-render-01, R-subagent-02 | refresh/setModel 契约、get_entries 增量、subagent 事件。**必跑 `pnpm smoke:rpc`** |
| CCR | R-model-02, R-model-03 | provider 生命周期、思考等级字段 |
| Electron | 全部渲染/IO 需求 | 进程模型、IPC 行为 |
| Electron / 改 CSP | R-render-02, R-render-01 | webSecurity 与 img-src 处理变化（blob URL 图片会静默裂图） |
| Electron / 改 getUserMedia/权限 | R-meeting-01 | MediaRecorder、麦克风权限与 keep-alive 插槽行为 |
| macOS（ditto/解压行为） | R-update-01 | 解压合并语义、ENOTDIR 路径随系统变化；换包安全依赖独立暂存目录与完整性校验 |
| Electron（<webview> 原语行为） | R-browser-01 | executeJavaScript/insertText/sendInputEvent/capturePage 语义、guest 事件派发与坐标体系 |

**升级前必做**：读本文 → 对照"上游依赖"列出的 issue 状态 → 若上游已发新版，先在本机隔离测相关需求 → 通过才合并到 Desktop。

### R-pkg-01　必选内置包：出厂即注册，会话退出不被抹

**需求**：Desktop 功能硬依赖的包（子代理、项目记忆、质量提示词/闸门、跨会话交接、任务清单）属于**必选内置包**：启动即检查并自动安装/注册（幂等；用户已装同域冲突包时按用户优先跳过并报告，不擅自动）；pi 会话进程退出时会把内存旧副本整包写回 `settings.json` 抹掉注册——进程退出事件（pi 落盘之后触发）必须补一次按 `pi-desktop.json` 期望列表的注册修复，关掉「注册 → 退出 → 被抹」循环。

**验收**：
- `BUILTIN_PACKAGES` 含 `pi-subagents`、`pi-scoped-memory`、`pi-quality-prompt`、`pi-quality-gates`、`pi-session-handoff`、`pi-plan-tool` 六条，每条带用途说明。
- Desktop 构造（启动）即触发一次幂等检查，不等第一次会话启动。
- 任一会话进程退出（自主退出 / Desktop 主动断开两条路径）后，被写回抹掉的期望列表注册自动补回。
- 用户已装同能力域冲突包（如上游 `pi-subagents`）时按用户优先跳过并报告，不替换。

**状态**：满足（2026-11-09 起：构造即检查 + 退出补注册；`pi-plan-tool` 补入清单）。

**回归触发**：改 `builtin-packages.ts`、`packages-repair.ts`、backend 的 `client.on('closed')` 与构造函数。测试：`tests/builtin-packages.test.ts`（清单断言）、`tests/pi-backend.test.ts`「退出后补注册」（模拟写回旧副本 + close，断言注册恢复）、`tests/repair-codemode.test.ts`。

### R-pkg-02　desktop_update_plan 提供方唯一：共用包优先，内置副本让位

**需求**：任务清单工具（`desktop_update_plan`）在任一时刻只能有一个提供方。装了 TUI/GUI 共用的 `@wengine-ai/pi-plan-tool`（#193 起属必选内置包，必定注册）时，desktop-policy 的内置副本必须在 launch 层让位；包声明了但没装上（离线/首启）时内置副本兜底（fail-open），工具永不缺席。配套地，包注册去重必须按包名判定：同一包「带版本范围」与「裸名」两种写法不得重复追加进 `settings.json` 或期望列表。

**验收**：
- 装了 `pi-plan-tool` 的会话里，`desktop_update_plan` 全局只注册一次，来源是 npm 包；pi 扩展加载阶段无同名冲突退出。
- 未装包时内置副本正常注册，清单功能可用。
- 同一包已注册（任一写法）时，`ensureBuiltinPackages` 不追加重复条目；`repairPackages` 写回时折叠已有重复（保留首次出现）。
- 期望列表（`pi-desktop.json`）同一包名只保留一条（以 builtin spec 归一）。

**状态**：满足（2026-11-09 修复 v0.1.47 双注册回归：launch 层探测 + 环境变量传递，与 `detectThirdPartyAsk` 同模式；真实 pi 进程探针验证修前冲突退出、修后 npm 包唯一注册）。

**回归触发**：改 `plan-package.ts`、`extensions/desktop-policy/plan.mjs` 的 `registerDesktopPlan`、backend launch 的 env 注入、`package-spec.ts` 的 `packageNameOf`。测试：`tests/plan-tool-provider.test.ts`（探测/让位/env 传递）、`tests/packages-repair.test.ts`（按名去重/折叠）、`tests/builtin-packages.test.ts`（幂等去重）。

### R-env-01　GUI 启动的子进程继承可用 PATH（语言服务器/包管理不依赖启动方式）

**需求**：从 Finder/Dock/系统会话恢复启动的 Electron 只继承系统最小 PATH（macOS 实测 `/usr/bin:/bin:/usr/sbin:/sbin`，无 `/opt/homebrew/bin`）。pi-lens 等组件按 `#!/usr/bin/env node` shebang 拉起 `typescript-language-server` 等语言服务器，PATH 缺 node 目录 → spawn 即 `env: node: No such file or directory`，所有 TS/JS 文件的 LSP 诊断全程 unavailable（2026-11-10 实测：09:03 Finder 启动后全天 `ready=0/5`）。主进程必须在任何子进程 spawn 前把磁盘上真实存在的常见 node/bin 目录补进 `process.env.PATH`，使 pi RPC、utility worker、语言服务器、npm 包管理统一继承，不依赖启动方式。

**验收**：
- darwin：最小 Finder PATH 下，存在的 `/opt/homebrew/bin`、`/opt/homebrew/sbin`、`/usr/local/bin`、`~/.local/bin`、`/opt/local/bin` 被追加，系统目录保持在前；不存在的目录绝不追加；重复调用幂等不产生重复项。
- 非 darwin（linux/win32）原样返回 PATH，不改动。
- PATH 未设置（undefined）时仍能产出可用 PATH；单个候选 stat 失败不影响其余目录。
- 补齐发生在主进程模块加载早期、任何 spawn 之前；backend spawn 的子进程 env（`{...process.env}` 组装）含补录目录。

**状态**：满足（2026-11-10，纯函数 `src/main/path-env.ts` + `src/main/index.ts` 入口调用）。

**回归触发**：改 `path-env.ts` 的候选目录/存在性判定、`index.ts` 里 `ensureGuiPath()` 的调用位置（不得晚于首个子进程 spawn）、backend/rpc-client/worker 的 env 组装。测试：`tests/path-env.test.ts`（8 条：最小 PATH 追加、不存在跳过、幂等、完整 PATH 不动、PATH 缺失、非 darwin 透传、stat 失败隔离、ensureGuiPath 写回 process.env 的子进程继承）。

### R-run-01　run 状态双向对账：假 idle（agent_start 丢失）必须自愈，侧栏菊花不失明

**需求**：backend 的 run 状态以 pi 本体为权威做双向对账。假 running（结算事件丢失、pi 已空闲）方向已有 watchdog + `get_state` 拉直（forceSettle）；假 idle（`agent_start` 事件丢失/连接窗口竞态，run 卡 idle 而 pi 实际在跑整个回合）方向此前是盲区——侧栏菊花消失、计时与停止失效、用户误以为会话挂了（2026-11-11 用户实报：165MB 会话连续工作 3+ 小时侧栏无菊花）。watchdog 扫描必须同时覆盖 idle run：会话文件仍在增长（pi 活跃时才会写转写）即发起 `get_state` 核实，`isStreaming || isCompacting || pendingMessageCount > 0`（`isStreaming` = 整个 agent 回合含工具执行全程）即按 `agent_start` 同语义拉直为 running 并广播；真空闲不动作。

**验收**：
- run 卡 idle 且会话文件 mtime 在静默窗内时，watchdog 单个周期（30s）内拉直为 running，并发出带 `timing.startedAt` 的 run 事件（侧栏菊花、计时、停止随之恢复）。
- 文件新鲜但 pi 真空闲（`get_state` 全假）时保持 idle，不产生 running 事件。
- 拉直后 pi 仍在跑期间不被翻回 idle；`stopUnconfirmed`/`retryUncertain`/结算握手中/待审批/核实中的 run 不被探针打扰。

**状态**：满足（2026-11-11，`backend.ts` stuckScan/verifyStuckRun 双向对账）。

**回归触发**：改 `backend.ts` 的 `stuckScan`/`verifyStuckRun`/`forceSettle`、`STUCK_SILENCE_MS` 语义、pi `get_state` 的 `isStreaming` 语义（现为 `_isAgentRunActive`，覆盖工具执行）。测试：`tests/run-selfheal.test.ts`（假 idle 自愈拉直 + 真空闲不误翻；假 running 方向既有用例保持绿）。

### R-run-02　孤儿 workflow 脚本结算守卫：协议失败后只打印脚本不得当作交付

**需求**：当模型调用 `subagent({ workflow: true })` 触发协议错误（如未在同一条回复附带 ```js workflow``` 围栏块），随后仅把内部 workflow 脚本当作普通回复正文输出（无任何 `toolCall`、`stopReason='stop'`）并收口时，宿主绝不能把这段未执行的脚本当成有效交付（非编排静默回到 idle，或编排被 `onSettled` 推进到 `done`/`concluding`）。Desktop 必须在结算守卫层拦下该回合，**绝不解析或执行正文里的脚本**，仅下发一次隐藏的有界纠正指令（经 `/desktop-retry-<gen>-workflow-script` 扩展桥接，验证 live 上下文与空闲状态），让模型改为真实发起子代理调用；若纠正回合再次出现孤儿脚本（即使未再调 `subagent` 报错），立即升级为明确错误提示（说明子代理未启动且脚本不会被执行），编排任务按取消收口并恢复访问模式。正常带解释的脚本示例、真实 `subagent` 调用、普通 JS 代码块与 `aborted`/停止回合均不得被误拦。

**验收**：
- 形状判定（`isOrphanWorkflowScriptMessage`）：仅命中「无 `toolCall` + 仅 1 个 `js`/`javascript` 围栏块（带 `workflow` 标签或体内含**裸** `runs.*(...)` 调用）+ 围栏外非空白正文 ≤16 字」；普通 `js`/`ts` 代码块、带完整说明的回复、含 `toolCall` 的消息、以及 `foo.runs.bar(` / `obj.runs.all(` 这类属性链成员调用均返回 false。
- 首次命中：`agent_settled` 与 `forceSettle` 均幂等拦截，不下发第二次；经 `/desktop-retry-<gen>-workflow-script` 注入 `display:false` 隐藏纠正，不报错卡；编排任务停留在当前 phase，纠正回合正常干活后流水线照常推进。
- **结算保持（hold）**：纠正期间 run 保持 `running`、计时延续、队列与停止能力不变，且**不得**向外部广播成功结算——转发的结算事件必须是 `desktop_retry_group_wait`（与「重试链未结束」同一形状）。否则定时任务/工作流会在纠正回合开始前就把该步骤判成成功并投递下一步（实测两步工作流复现）。
- **失败传导**：纠正被运行时拒绝（真实契约：pi 的 handler 抛错 → `extension_error` 事件 + RPC 以 `handled` 成功返回，见 `core/agent-session.js:1878-1894`）或超时未启动时，必须以可见错误 + 终态收口：错误先经 run 事件到达（自动化据此记录真实失败原因），再补发合成结算；自动化步骤记 `failed`、后续步骤保持 `pending`、不自动派发排队追问（队列保留给用户处置）。
- **纠正启动哨兵**：纠正命令被运行时吞掉（既无回合也无报错）时按超时失败收口，不得让 run 永久悬在 running。
- **归属与时序**：迟到的 `extension_error`（用户已停止或已开启新任务）不得伪造错误卡；`setEffectiveMode` 抛错（如仍有待审批）不得吞掉取消状态与错误广播。
- 协议失败判定：只有 subagent 工具结果的报错文案命中 pi-subagents 协议措辞（```js workflow 约定 / `workflow: true` 用法 / fenced block 校验，`isWorkflowProtocolFailure`）才武装守卫；超时、agent 不可用等非协议失败不触发纠正，后续一次成功调用即撤销资格（末条贴脚本仅作说明不算未交付）。
- 再次命中（含纠正回合不再调 `subagent` 直接又贴脚本）：不再自动纠正，设置明确错误 `run.view.error`（含「子代理未启动」「不会被执行」），编排任务取消并还原 `userMode`。
- 扩展桥接校验：拒绝旧 generation、错误 sessionFile、非空闲/有排队、重放 token、末条非 `assistant stop` 或含 `toolCall` 的上下文（error/aborted/length 交给既有中止/重试语义）；`consumed` 集合只在 session_shutdown 整体清空（不得按容量淘汰，否则会重放纠正）。
- **已知边界（有意保守，宁漏不误拦）**：同一条回复含 2 个及以上 js 围栏不判孤儿；`stopReason='aborted'/'error'` 不判（未收口的回合交给既有中止/重试语义）。
- 零误拦：本回合无 `subagent` 报错、回复含完整正文说明、`stopReason='aborted'` 或用户主动停止时均不触发。

**自动化结算/错误归属**：等待中的步骤只接受「武装之后新开过回合」的真实结算与「与武装时基线不同」的新 run 错误——上一步纠正回合补发的迟到结算（`agent_settled` 无 source、无新回合）不得替下一步收尾，backend 重放的 run 视图里携带的历史错误不得让当前步骤失败；宿主合成信号（`desktop-force-settle` / `desktop-workflow-script-fail`）由 backend 保证恰好一次，直接可信。

**状态**：满足（2026-12-22，`src/shared/workflow-script-guard.ts` + `src/main/pi/backend.ts` + `src/main/pi/automation-service.ts` 失败传导与结算/错误归属 + `extensions/desktop-policy/retry-continuation.mjs`）。首轮独立审查（`/tmp/pr249-review.fd1fa395.md`，APPROVE）提出的 F1（真实拒绝路径零覆盖）/F3（成员调用误判）/F5（模式恢复抛错吞掉收口）已在本条验收内闭合；第二轮只读复核的「迟到结算误判下一步成功」「历史 run 错误误归当前步骤」「丢结算用例名不副实」「协议判定过宽」四项已按本轮修订闭合（迟到结算归属实测：修前第二步被误判成功，修后必须等自己的回合结算）。

**回归触发**：改 `workflow-script-guard.ts` 判定规则、`backend.ts` 的 `workflowScriptGuard` / `dispatchWorkflowScriptCorrection` / `failWorkflowScriptCorrection` / `forceSettle` / `agent_settled` / `advanceOrchestrator` 的结算转发、`automation-service.ts` 的 `stepErrors` 传导与结算/错误归属、`retry-continuation.mjs` 的 `-workflow-script` 扩展命令。测试：`tests/workflow-script-guard.test.ts`（形状判定 + 成员调用/多围栏边界 + 协议文案正反例）、`tests/retry-continuation.test.ts`（命令校验/去重）、`tests/pi-backend.test.ts`（16 条：一次性纠正、升级报错、forceSettle 恰好补发一次、真实 `extension_error`、纠正被吞哨兵超时、自动化两步时序与失败传导、迟到错误归属、迟到结算不得推进下一步、模式恢复抛错仍收口、零误拦反例）、`tests/pi-automation.test.ts`（迟到无 source 结算不得收尾武装步骤、历史错误重放不归因当前步骤）、`tests/orphan-workflow-guard.browser.cjs`（真实 Chromium：纠正期间不误报错误横幅、失败横幅留存且可关闭）。变异复验（2026-12-22 实测红数）：禁用 `workflowScriptGuard` → 15 条红；短路 `extension_error` 分支 → 2 条红；移除结算归属门 → 1 条红；协议判定放宽为 `/workflow/i` → 2 条红。


### R-browser-01　工作台浏览器 agent 通道：一切输入注入 webview guest，绝不碰系统鼠标/键盘

**需求**：agent（`desktop_browser` 工具）驱动工作台内置浏览器时，所有输入必须通过 WebviewLike 原语注入 guest（`executeJavaScript` / `insertText` / `sendInputEvent` / `capturePage`），坐标点击只落在 guest 视口内；绝不调用全局鼠标/键盘 API，也不需要屏幕录制权限——用户当前正在使用的窗口不受影响。通道复用保留 ui.input 载荷模式（title=`desktop-browser`）：backend 在 `extension_ui_request` 处 fail-closed 校验（动作枚举、URL 仅 http/https、ref 形如 `e<数字>`、evaluate ≤100k 字符、timeoutMs 钳 1–30s、screenshot path 须绝对路径），合法载荷不弹卡片，以 `browser-agent` 事件转交渲染层执行器，应答经 `extension_ui_response` 回传；渲染层未挂载浏览器面板时回「未打开」可读错误而非悬挂。

**验收**：
- E2E（真实 Chromium，iframe 替身忠实模拟四原语）：list/snapshot/click/type/scroll/evaluate/screenshot 全链路绿；click 后 guest 内计数器 +1（sendInputEvent 坐标 → 真实 DOM click），type 走 insertText（clear 先清后输），evaluate 求值 guest 表达式，screenshot 回 PNG 图片块。
- snapshot 枚举交互元素带 `e<数字>` ref 与视口 bounds；ref 失效（页面重渲染）报可读错误并提示重新 snapshot；未知动作 fail-closed。
- 桥接校验：`file:`/`javascript:`/`data:`/`ftp:` 一律拒绝；坏 JSON/未知动作/缺 ref/text/code 报错；timeoutMs/maxElements 越界是钳制纠正不是拒绝；scroll.ref 形状无效直接拒绝（不静默降级成整页滚动）；screenshot path 拒绝控制字节。
- **远控隔离**：browser-agent 事件绝不进远控 SSE（可见性 fail-open 降级时也不漏）；desktop-browser 对话不进远控 pendingDialogs；远控 /api/respond 被守卫拒绝（远端不得抢答桌面内部通道）；移动端 viewer INTERNAL_CHANNELS 同步收录。
- **主进程只转发校验后参数**：渲染层拿到的 placeholder 与 norm.params 完全一致（越界值已钳制），校验不是「判一下就透传原文」。
- **快照保护**：密码框（type=password）值绝不进快照（只标 `secret`，如 `[密码框，值不回传]`）；click 对 disabled/被遮挡元素拒绝；type 核验可编辑性与真实焦点（焦点失败防误输入）。
- **输入真实性**：sendInputEvent 用 Electron 类型名 `mouseMove`（非 mouseMoved），逐段 await Promise 并传播失败（不误报成功）；scroll(ref) 生成可求值的 IIFE。
- **open 生命周期**：冷启动只走工作台 opener 钩子（不碰聊天链接通道——该链路可能回退系统浏览器）；同 URL 只聚焦不重载；新标签按精确 id 等待（不按下标猜）；open 遵守 timeoutMs。
- 工具调用不悬挂：60s 兜底超时回错误；用户取消（signal aborted / respond cancelled）回「已取消」。
- 变异验证（2026-12-29 实测红数）：click 落点偏移 50px → E2E 红（guest 内 click 不再触发）；协议白名单短路 → 桥接单测红。
- **真实 Electron 原语**：`tests/browser-webview-primitives.electron.cjs`（真实 `<webview>`）验证 mouseMove 类型 + Promise 返回、三段式 click 触发 guest 内 DOM click、insertText 落字、capturePage 可用。
- **复核探针复跑**（2026-12-29 修订后 9/9 绿）：转发参数=norm.params、pendingDialogs 隔离、远端抢答守卫、SSE fail-open 不漏、快照无密码、冷启 open 仅 opener、evaluate 30 万字符截断（200005）、scroll(ref) 可求值、click 派发挂起不早报（300ms 后才回包且失败传播）。

**状态**：满足（2026-12-29 初版 + 同日复核修订：远控隔离、快照保护、参数转发、输入真实性、open 生命周期五组修订后复跑全绿）。红证据：`/tmp/desktop-browser-red.log`（扩展 19 failed / 桥接 collect 失败 / E2E import 失败三份）。

**回归触发**：改 `browser-bridge.ts` 校验规则、`browser-agent.ts` 执行器（坐标换算/ref 定位/超时/序列化上限/遮挡与焦点校验）、`backend.ts` 的 desktop-browser 拦截分支与 pendingDialogs/assertNotBrowserDialog、`remote-server.ts` 的 eventVisible/INTERNAL_CHANNELS、`src/main/index.ts` 的远控 respond 守卫接线、`BrowserPanel.tsx` 注册表与 open 生命周期、`extensions/desktop-browser/index.mjs` 载荷编码。测试：`tests/desktop-browser-extension.test.ts`、`tests/browser-bridge.test.ts`（17 用例）、`tests/browser-agent-channel.test.ts`（7 用例：SSE fail-open 隔离、pendingDialogs/respond 守卫、转发参数钳制、click await 时序、evaluate 截断、scroll(ref) IIFE、open 仅 opener）、`tests/desktop-browser.browser.cjs`（真实 Chromium E2E，20 checks 含密码/遮挡/禁用/不可输入）、`tests/browser-webview-primitives.electron.cjs`（真实 `<webview>` 原语 smoke）、`tests/remote-server.test.ts`（fixture 同步守卫）。

### R-browser-02　打包产物必须携带 desktop-browser 扩展，工具随会话可用

**需求**：desktop-browser 扩展经 backend `-e` 注入（与 desktop-schedule 等同模式），打包产物 extraResources 必须包含 `extensions/desktop-browser` → `desktop-browser`；缺失时 `desktop_browser` 工具不注册，agent 无法驱动工作台浏览器（静默降级）。

**验收**：`package.json` build.extraResources 含 desktop-browser；backend 启动参数含 `...browserArgs`；扩展注册的工具名 `desktop_browser`，描述含「不碰系统鼠标」「工作台浏览器」护栏文案。

**状态**：满足（2026-12-29）。测试：`tests/desktop-browser-extension.test.ts` source contract 用例。

**回归触发**：改 `package.json` extraResources、`backend.ts` 扩展注入区（scheduleArgs/browserArgs 附近）、扩展目录名。测试：`tests/desktop-browser-extension.test.ts`。
