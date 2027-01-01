# 更新日志 / Changelog

所有重要变更记录在本文件。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。
README 只保留最近版本摘要；本文件为完整记录。

## [Unreleased]

### English

- Added a per-session manual refresh: right-click a chat in the sidebar and pick "Refresh chat" (or press ⌘⇧U / Ctrl+Shift+U) to force a history re-read of that session. This rescues the stuck state where new messages are on disk but the view never shows them (previously the only fix was restarting the app): the forced read bypasses the run-generation guard that silently dropped refresh results mid-run, clears the session's transient overlays (streaming ghost, tool progress, queued steer, compaction marker), keeps unconfirmed queued sends and old history on failure with a visible error instead of silent retry, and on success bumps a per-session history epoch so the chat resets its tail window, shows the new messages and re-sticks to the bottom. Normal automatic refresh keeps its existing semantics. Review hardening: while a forced refresh is in flight, ordinary event-driven refreshes are deferred instead of racing the read token; an in-flight "load earlier" fetch can no longer commit a stale snapshot over the forced result; unpublished stream buffers are dropped so flushed ghosts cannot resurrect after the refresh; the epoch bump and transient cleanup apply to the resolved identity when an external snapshot redirects to its fork tail; every successful forced refresh is followed by one serial re-read of the latest tail (covering forks to a new historyKey and messages that landed on disk after the snapshot, with deferred refresh requests settled by that re-read); and the sidebar context menu is clamped to the viewport so the new item stays clickable for sessions near the bottom of the window.

### 中文

- 新增单会话手动刷新：侧栏会话右键选「刷新会话」（或按 ⌘⇧U / Ctrl+Shift+U）对该会话发起强制历史重读，就地拯救「消息已落盘但界面不显示」的卡死状态（此前只能重启 app）：强制读绕过运行换代时会静默丢弃结果的代际守卫，清理该会话卡死的瞬态覆盖（流式残影、工具进度、排队 steer、压缩标记）；读失败保留未确认排队消息与旧历史并给出可见错误，不再静默退避；成功后递增每会话 history 纪元，聊天重置尾部窗口、显示新消息并恢复贴底跟随。普通自动刷新语义不变。审查加固：强读在途时事件刷新延后调度（不再竞争读取序号）；在途的「更早消息」补拉不得把旧快照覆盖到强读结果上；未发布的流式缓存一并丢弃，flush 后残影不复活；外部快照重定向到链尾别名时，纪元自增与瞬态清理落在实际读取身份上；每次强读成功后固定串行补读最新尾部（覆盖切到新链尾的 fork 与快照后落盘的新消息，被延后的刷新请求由补读结算）；侧栏右键菜单按实际高度钳制到视口内，窗口底部的会话也能点到新增项。


## [0.1.81] - 2026-12-26

### English

- Declared AppleEvents usage in the packaged app's Info.plist. Without `NSAppleEventsUsageDescription`, macOS refuses to even ask for the Automation permission, so the computer-use MCP could not bootstrap any app session inside PI Desktop and every call failed with `bootstrapTimedOut`. After updating, macOS prompts for Automation permission the first time it is needed; granting it (plus Screen Recording for screenshots) enables background computer use.

- Fixed session map and in-session search jumps not working at all. The map and the search hand out bare entry IDs while chat messages are keyed as `history:<entryId>`, so a click never matched any rendered message; targets outside the tail render window (or still unpaged on disk) silently did nothing; growing the render window was misread as a session switch and immediately reset, which also broke the "Earlier messages" button entirely (clicking it did nothing in 0.1.80); and the bottom-follow logic pulled the view back to the bottom after each programmatic jump. Clicks now resolve the owning turn (user turns key as `history:<entryId>`, assistant turns as `execution-…`), expand the window or page in earlier history as needed, land on the message, and abandoned lookups give up cleanly without disabling auto-follow. Reported as the session map filter finding chapters that did nothing when clicked.

### 中文

- 打包产物 Info.plist 补充 `NSAppleEventsUsageDescription` 声明。缺该键时 macOS 连「自动化」授权弹窗都不会发起，computer-use MCP 在 PI Desktop 内无法引导任何应用会话（所有调用报 `bootstrapTimedOut`）。更新后首次使用时 macOS 会请求自动化授权；允许（截图另需屏幕录制）后即可使用后台电脑操作。

- 修复会话地图与会话内搜索定位完全无效。两者下发的是裸 entryId，而聊天消息以 `history:<entryId>` 为键，点击永远匹配不到任何已渲染消息；目标在尾部渲染窗口之外（或还在盘上未分页）时静默无操作；扩窗会被误判成切换会话并立刻打回 60 轮——这也让「更早的消息」按钮完全失效（0.1.80 实测点按钮 60→60 毫无变化）；程序化定位后贴底跟随还会把视图拉回底部。现在点击先解析所属轮次（user 轮为 `history:<entryId>`、assistant 执行轮为 `execution-…`），按需扩窗或补拉更早历史后落到目标消息；找不到目标时干净放弃，不再悬挂、也不再关闭自动跟随。用户实报为「会话地图筛到章节，点击没反应」。


## [0.1.80] - 2026-12-26

### English

- Bundled pi is upgraded to **1.12.0** (local pi 1.12.x is also accepted). Upstream changes: a moderate ReDoS in version range parsing is fixed by updating `semver` to 7.8.6 (GHSA-rfgr-cjwv-66j6); the `bash` tool no longer reports a misleading timeout message for a shell that already exited (setup time after `spawn()` was counted, so `sleep 0.2` could report "exited with code 3 after 0 seconds"); and expired Google AI Ultra sign-in errors now say "Please sign in again". There are no breaking changes and no session or user-data format changes.

### 中文

- 内置 pi 升级到 **1.12.0**（同时支持本机 1.12.x）。上游主要变化：修复版本范围解析中的中危 ReDoS 漏洞（`semver` 升到 7.8.6，GHSA-rfgr-cjwv-66j6）；修复 `bash` 工具对已退出 shell 的超时文案误报（把 `spawn()` 之后的 setup 时间也算了进去，导致 `sleep 0.2` 可能报「exited with code 3 after 0 seconds」）；Google AI Ultra 登录过期错误文案改为「Please sign in again」。本次无 breaking change，会话与用户数据格式均无变化。

## [0.1.79] - 2026-12-25

### English

- Fixed image pasting into the composer sometimes doing nothing at all. When the clipboard advertised an image or a file URL together with plain text but exposed no `File` object, the paste handler returned early on the text and never asked the main process for the image, so the image was dropped without any feedback. Image and file-URL clipboard types now take the attachment path even when text is present, pastes made while a previous attachment is still importing are queued instead of silently discarded, and a paste that ends up producing no attachment puts the original text back into the composer — with a visible reason when the clipboard advertised an image that could not be read — instead of leaving the input empty. Reported as intermittent paste failures with images copied from chat tools.

### 中文

- 修复输入框粘贴图片偶发完全无反应。剪贴板声明了图片或文件 URL、同时又带文本、却没有 `File` 对象时，旧逻辑一看到文本就按纯文本放行并直接返回，根本不会去主进程取图片，图片被整段吞掉且没有任何提示。现在这类剪贴板一律走附件通道（即使同时带文本）；上一次导入未完成时的后续粘贴改为排队顺序处理，不再静默丢弃；附件通道最终什么都没读到时，原文退回输入框（声明了图片却读不到时给出可见原因），不再出现「文本与图片一起消失」。用户实报为「聊天工具复制的图片时好时坏」。

## [0.1.78] - 2026-12-24

### English

- The task progress panel no longer shows an earlier task's checklist as if it were the current one. The main-process fallback only discarded a previous round's plan when every step was completed, so an unfinished checklist survived across later requests: after the work had been delivered, the panel could still show something like "1/8" from a plan written many hours earlier. Both layers now apply the same rule already described in R-plan-01 — only a checklist written after the latest user message is shown, and a new round without its own checklist shows the empty state instead of reviving the old one. The staleness check is also recomputed against the newest round boundary on every read, so a plan becomes stale as soon as another user message lands, even while history is parsed incrementally.

### 中文

- 任务进度面板不再把上一个任务的清单当成当前进度。主进程兜底此前只在「旧清单全部完成」时才清除它，未完成的旧清单会跨越后续多个提问一直保留：结果交付后，面板仍可能显示几十小时前写下的「1/8」。现在两层统一按 R-plan-01 的口径——只显示最后一次用户消息之后写入的清单；新一轮还没建清单时显示空状态，不再复活旧清单。过期判定也改为每次读取时按最新轮次边界重算：即使历史走增量解析，只要再来一条用户消息，旧清单就立即失效。

## [0.1.77] - 2026-12-23

### English

- Orchestrator sessions stay orchestrated after restarting Desktop. Previously, reopening an existing session after a restart brought it back as a normal session with whatever model pi defaulted to, not your configured planner — you had to re-enable Orchestrator from the model menu. A session that used Orchestrator now remembers that across restarts and reconnects with your current project (or global) orchestrator pair, with the planner model active right away. Switching the session back to a plain model still turns it off for good.
- Orphaned subagent workflow scripts are no longer treated as a delivered answer. When a `subagent({ workflow: true })` call failed protocol validation and the model replied by printing only a ```js workflow``` script as plain text (without launching any subagent), Desktop used to accept the turn as finished — even closing an orchestrator task as done. Desktop now intercepts that settlement without executing the printed script, sends one bounded hidden correction asking the model to actually launch subagents, and if the model still prints an orphaned script, surfaces an explicit error stating that no subagents were started and cancels the orchestrator task instead of pretending the work succeeded.
- Scheduled tasks and workflows no longer run ahead of that correction. The intercepted turn used to broadcast "finished" while the correction was still in flight, so a multi-step automation jumped to its next step and reported the failed step as successful; the run now stays active until the correction really settles, and if the correction is refused or never starts, the step fails with the actual reason and later steps are not dispatched. A settlement left over from the held turn can no longer finish the next queued step, and replayed historical errors no longer fail the step that is currently waiting.
- A finished answer no longer talks to itself into a second reply. In an orchestrated session, once the planner had answered a plain question and declared it done, the tool result was fed back for one more model request. In one unusually long real session, that extra request treated an earlier image as current input, rewrote a task that was already finished, and appended an unrelated reply under the answer. Declaring "question answered" now closes that turn — including the case where the planner jotted a task checklist in the same reply — so the answer you saw stays the last word. Queued follow-up questions are still delivered normally, and a stray declaration in a later working round no longer cuts that round short. A declaration raised from inside a nested tool call (for example a codemode script calling it on the planner's behalf) is ignored as well, so an inner call can never close the outer batch or skip plan approval.
- The right-click menu for chat links (and the `file://` link menu that shares it) is readable again. It used to be mounted outside the themed subtree, so it inherited a light-gray text color and fell back to a plain white background — measured 1.21:1 contrast in *both* light and dark themes, i.e. effectively invisible. It now mounts inside the themed subtree with its rules scoped accordingly: text colour follows the theme (16.8:1 light, 16.1:1 dark) while the original item padding, font size and primary weight are preserved.

### 中文

- 编排会话重启 Desktop 后仍是编排会话。此前重启后打开既有会话，会以普通会话连接，模型变成 pi 默认的模型而不是配对里的 planner——需要手动在模型菜单重新开启 Orchestrator。现在开启过编排的会话会跨重启记住这一状态：重连时自动重挂当前的配对（项目覆盖优先于全局，与实时配置保持一致），并立即切到 planner 模型。手动切回普通模型则仍然会彻底退出编排。
- 孤儿 subagent workflow 脚本不再被当作已完成交付。以前当模型调用 `subagent({ workflow: true })` 触发协议校验失败、随后只在回复正文打印一段 ```js workflow``` 代码（并未真正发起任何子代理）并结束回合时，Desktop 会把它当成正常回复收口，甚至把编排任务判为完成。现在 Desktop 会在结算时拦下该回合（绝不执行正文里的脚本），先下发一次有界隐藏纠正要求模型真正发起子代理；若纠正回合仍然只打印脚本，则明确报错提示「子代理未启动、脚本不会被执行」，并取消编排任务，不再假装任务已交付。
- 定时任务与工作流不再抢在纠正之前继续。被拦下的回合一度会在纠正还没返回时就广播「已完成」，导致多步骤自动化跳到下一步、并把失败步骤记成成功；现在会话会保持运行直到纠正真正收口，若纠正被拒绝或始终没开始，则该步骤带着真实原因失败，后续步骤不再投递。 被扣下回合遗留的迟到结算不再替下一步收尾，重放的历史错误也不会让正在等待的步骤失败。
- 回答完毕后不再“自己接着说话”。编排会话里，规划者答完一个普通问题并声明已答完后，工具结果会再触发一次模型请求。一次超长真实会话中，这轮多余请求把较早的图片当成当前输入，重写已经完成的任务，并在答案后面补了一段无关回复。现在声明「问题已答完」会收口这一回合——包括规划者同回合顺手记了任务清单的情况——你看到的答案就是最后一句；排队发送的追问仍会正常送达；后续工作回合里误调该声明，也不会再把那一回合提前掐断。由嵌套工具调用内部发出的声明（例如 codemode 脚本代规划者调用）同样不生效——内层调用不能替外层批次收口，也不能跳过计划审批。
- 聊天链接的右键菜单（以及共用它的 `file://` 链接菜单）重新可读了。此前菜单渲染在主题子树之外，继承浅灰文字并回落到纯白背景——实测明暗两套主题都只有 1.21:1，基本看不清。现在菜单挂进主题子树并同步收窄样式选择器：文字颜色跟随主题（亮色 16.8:1、暗色 16.1:1），同时保留原有菜单项内边距、字号与主项字重。

## [0.1.76] - 2026-12-22

### English

- Bundled pi is upgraded to **1.11.0**, and local pi **1.11.x** is now accepted too. Highlights from upstream 1.11.0: new Claude Opus 5.6 and Sonnet 5.6 and Gemini Helium models, plus `models.json` support for declaring decision and image models; `@` completion and file tools no longer drop a leading `@` or mangle Unicode spaces in file paths; much faster streaming in long transcripts and a clear notice at the top when earlier messages have been compacted into a summary; fixes for model lists leaking models you can't use on another provider and for each tool call re-looking-up the shell on Windows.

### 中文

- 内置 pi 升级到 **1.11.0**，同时支持本机 **1.11.x** 版本。上游 1.11.0 主要变化：新增 Claude Opus 5.6 / Sonnet 5.6 与 Gemini Helium 模型，`models.json` 支持声明决策/图像模型；修复文件工具吞掉路径开头的 `@` 或改写文件名中的 Unicode 空格问题；长对话流式渲染占用 CPU 大幅降低，会话压缩后顶部会提示更早消息已并入下方摘要；修复模型列表跨供应商误显无权限模型、Windows 下工具每次执行重复查找 shell 带来的百毫秒级延迟。


## [0.1.75] - 2026-12-21

### English

- Orchestrator slash-command blocks are now visible and stay visible. Sending an extension command like `/goal-resume` while an orchestrator task is running used to look like the app ignored you: the rejection banner was instantly wiped by the active task's own event stream. The rejection now shows as a dismissible hint above the composer (plus a system notification), the command text returns to the input, and the hint only leaves when the task actually finishes — an active task no longer erases it.
- The phantom-idle self-heal now finishes the job. When Desktop recovers a stalled run (task looks running but the model is actually idle), the orchestrator state machine now advances like a real settlement: the task moves on or completes instead of staying stuck "active" forever — previously an extension command could stay blocked for 15+ minutes until you manually stopped the task.

### 中文

- 编排会话的斜杠命令拦截现在可见且不会消失。任务运行中发送 `/goal-resume` 之类的扩展命令，以前看起来像「发送没反应」：拒绝横幅刚出现就被活跃任务自己的事件流抹掉。现在拒绝以可关闭的提示条显示在输入框上方（并弹系统通知），命令文字退回输入框，提示只在任务真正收口后才退场——活跃任务不再把它擦掉。
- 假 idle 自愈现在会做完收尾。Desktop 自愈卡死的运行（看起来在跑、实际模型已空闲）时，编排状态机会像真实结算一样推进：任务继续走完或收口，而不是永远卡在「活跃」——以前扩展命令可能被拦 15 分钟以上，直到你手动停止任务。

## [0.1.74] - 2026-12-21

### English

- Orchestrator sessions now end with an actual answer. When the reviewer approves the executor's work, the planner gets one more turn to write the final conclusion for you, so the last thing you read is a direct answer to your question — not the reviewer's "accepted, item-by-item verified" table (a real session showed exactly that: a cost-estimation question was answered by a verification checklist). Pure questions are also closed correctly: when the planner has already answered and calls the new "question answered" declaration, nothing is dispatched to the executor even if it jotted down a task checklist for its own notes.

### 中文

- 编排会话现在以真正的回答收尾：复核者验收通过后，规划者会再写一个面向你的结论回合，你读到的最后一条是对问题的直接回答——不再是复核者的「验收通过 + 逐项复验表」（实报一个成本测算问题最后被一张复验表答非所问）。纯问答也能正确收口：规划者答完后调用新增的「问题已答完」声明，即使它顺手记了任务清单，也不会再派发执行者。

## [0.1.73] - 2026-12-15

### English

- Stopping a running task now cancels **only the current turn** and keeps the follow-up queue intact (including image attachments) in the queue panel, waiting for your instruction instead of auto-sending. Previously Stop cleared the whole queue and pushed the plain text back into the composer — the queued text you spent ages writing got mixed in and screenshot attachments were lost on that path. You can now send each queued item with "Send now" (images re-attached), recall one into the composer (text + images), remove it, or keep typing a new prompt.

### 中文

- 停止运行中的任务现在只取消**当前这一回合**，追问队列（含图片附件）原样保留在队列面板，等待你的指令而不是自动发出。此前停止会清空整个队列并把纯文本回退到输入框——想很久打出来的排队内容被搅进输入框，截图附件在这条回退路径上必然丢失。现在可以逐条「立即」发送（图片随发重带）、取回某条到输入框（文字 + 图片）、删除，或继续补充新任务。

## [0.1.72] - 2026-12-15

### English

- While a task is running, the model's newest text now appears **below** the tool list instead of above it. Previously, when the model explained something and then kept running tools, that explanation was pushed out of view by the tool rows (one real case had 26 steps), so it looked as if the model had stopped producing text. Earlier narration stays where it happened, extension/compaction audit lines keep their chronological position, and scrolling up to read history is never pulled back down.

### 中文

- 任务运行中，模型最新输出的文字现在排在工具列表**下方**而不是上方。此前模型说完一段解释后又继续跑工具时，这段文字会被工具行顶出视口（实报一例 26 步），看起来像「模型没在说话」。更早的叙述仍留在发生时原位，扩展留痕 / 压缩行保持时序；手动上翻阅读历史不会被抢回底部。

## [0.1.71] - 2026-12-14

### English

- The "Idle task" shortcut on the new-session home page is removed. It only prefilled a "take your time" prompt without actually queuing or deferring anything, which was misleading; use Automations for scheduled or deferred runs. The other three shortcuts (weekly report, fix errors, make a PPT) are unchanged.
- Added a design research note comparing Orca's multi-agent orchestration, bot memory and Antigravity quota handling with PI Desktop, with improvement proposals for the agy quota display and delegation routing (documentation only, no code changes).

### 中文

- 去掉新建任务首页的「闲时任务」快捷入口：它只会预填一句「不着急慢慢做」的提示词，并不会真正排队或延后执行，容易让人误解；需要定时/延后执行请用「自动化」。其余三个入口（周报总结、报错修复、PPT 制作）不变。
- 新增调研设计文档：对照 Orca 多代理编排、Bot 记忆与 Antigravity 额度机制与 PI Desktop 的差异，给出 agy 额度展示与委派路由的改造方案（仅文档，无代码改动）。

## [0.1.70] - 2026-12-12

### English

- Bundled pi is upgraded to 1.10.0 (from 1.9.1). Long transcripts render much faster (a 50,000-line frame takes about 8 ms instead of 57 ms), GPT-6.3 Astra is available on the OpenAI providers, and llama.cpp models offer the thinking levels their chat template reports. Fixes: extensions no longer see the previous model's name in the system prompt after a model switch, the same AGENTS.md is no longer injected twice through symlinks or Windows path casing, and cache-miss notices no longer blame a model switch when the provider serves a differently-spelled model ID. The local pi compatibility window widens to [0.85.1, 1.11.0).

### 中文

- 内置 pi 从 1.9.1 升级到 1.10.0：长转录渲染大幅提速（5 万行一帧约 8ms，原先 57ms），OpenAI 系新增 GPT-6.3 Astra，llama.cpp 模型按 chat template 提供思考级别。修复：模型切换后扩展看到的系统提示词不再残留旧模型名；同一份 AGENTS.md 经 symlink 或 Windows 路径大小写不再重复注入；供应商返回的模型 ID 拼写与配置不一致时，缓存未命中不再误报为模型切换所致。本机 pi 兼容区间放宽到 [0.85.1, 1.11.0)。

## [0.1.69] - 2026-12-11

### English

- Orchestrator sessions can use extension slash commands again, most importantly `/goal` (pi-goal-x): while the session is idle such a command runs its own turn flow (goal drafting, checkpoints) and the orchestrator stays out of its way instead of rejecting it, so the command is also visible in the slash menu again. While an orchestrator task is unfinished (running, mid-dispatch, or left non-terminal by a settle self-heal) these commands are still refused - they would interrupt or be mis-claimed by the executor's turn - and stay hidden from the menu while running. Unknown slash commands are likewise refused while a task is unfinished, in case a stale command table mislabels a real extension command. Plan mode keeps rejecting slash commands as before.
- Long answers no longer lose their file links mid-sentence. Some upstream providers deliver one reply as several adjacent text blocks, and when the split landed inside a Markdown link the chat showed a dangling fragment like "write order (…/File.java:1279)" instead of the link. Adjacent text blocks of the same reply are now merged before rendering, so the whole link — and any other inline Markdown spanning a split — renders intact. Separate replies stay separate.

### 中文

- 编排会话重新支持扩展命令，最典型的是 `/goal`（pi-goal-x）：会话空闲时命令自管回合流（目标起草、检查点），编排状态机保持被动而非拒绝，斜杠菜单也因此重新显示这些命令。编排任务尚未结束（运行中、派发窗口、或结算自愈留下的非终态残留）时仍然拒绝扩展命令（会插入或被误认领进执行者回合），运行中菜单也隐藏它们；任务未结束时未入表的斜杠命令同样拒绝，以防陈旧命令表把真扩展命令误判为普通文本。计划模式对斜杠命令的拒绝行为不变。
- 长回答里的文件链接不再从中间断掉。部分上游分片会把一条回复拆成多个相邻文本块，切点落在 Markdown 链接中间时，聊天区只剩「顺序 (…/File.java:1279)」这样的孤行残片。现在同一条回复内相邻的文本块会先合并再渲染，完整链接及任何跨分片的行内 Markdown 都能正常显示；两条独立回复仍然各自成段。

## [0.1.68] - 2026-12-11

### English

- Bundled pi is upgraded to 1.9.1 (from 1.8.0). The system prompt now names the model it is sent to, slow resizes of long transcripts are fixed, and pi no longer hangs on exit when a stdio MCP server left a process holding its output open. Pi 1.9.0 adds Google AI Ultra plan sign-in, codemode api() lookup and ranked/labelled models. The local pi compatibility window widens to [0.85.1, 1.10.0).

### 中文

- 内置 pi 从 1.8.0 升级到 1.9.1：系统提示词会随模型切换标注目标模型，修复长转录窗口缩放缓慢，MCP stdio 服务残留进程导致退出卡住的问题也已修复。pi 1.9.0 新增 Google AI Ultra 套餐登录、codemode api() 查找与模型排序标签。本机 pi 兼容区间放宽到 [0.85.1, 1.10.0)。

## [0.1.67] - 2026-12-10

### English

- Scheduled tasks can now delete themselves while running. Asking the desktop_schedule tool to cancel a task that is currently executing no longer fails with "stop the task first": the task is marked for deletion, stops triggering new runs immediately, the current run finishes normally and keeps its result, and the task is removed automatically once that run ends. The automation page shows a "pending deletion" state and disables re-enabling, editing and manual runs until then.
- Stopping an Antigravity subagent now lets it actually clean up. Previously the runner sent the ACP cancel notice and killed the agent in the same instant, so an agent busy running a tool never read the notice and its own child work was left to be force-killed. The agent now gets a short grace period to handle the cancellation before it is terminated; the hard kill fallback is unchanged, so nothing is left behind.
- Orchestrator and plan sessions now accept skill commands (`/skill:<name> …`). They expand to plain text before the turn starts, so they work exactly like normal input — the planner receives the full skill content and the task proceeds through its usual phases. Extension commands that start their own turn are still rejected (now naming the command and the reason), and unknown slash commands stay rejected in these restricted modes so late-loaded extensions cannot bypass them. The slash menu in an orchestrator session lists skills and templates only, so you never pick a command that would just fail.

### 中文

- 定时任务现在可以在运行中被删除。用 desktop_schedule 取消一个正在执行的任务不再被「请先停止此任务的运行」拒绝：任务会被标记为删除中，立即停止后续触发，当前一轮正常跑完并保留结果，本轮结束后自动真正移除。自动化页面对删除中的任务显示「删除中」状态，并在移除前禁用重新启用、编辑与立即运行。
- 停止 Antigravity 子代理时，它现在能真正做完收尾。以前 runner 发出取消通知的同时就把 agent 杀掉，正在执行工具的 agent 根本读不到那条通知，它自己拉起的子任务只能被强杀。现在 agent 会先得到一个短暂的宽限期来处理取消，之后才被终止；硬杀兜底不变，不会留下残留进程。
- 编排与计划会话现在支持技能命令（`/skill:<名称> …`）。技能在回合开始前展开成普通文本，效果与普通输入一致——规划者收到完整技能内容，任务照常推进。会自启动回合的扩展命令仍被拒绝（现在会点名命令并说明原因），未知斜杠命令在这两种受限模式下继续拒绝，避免迟加载的扩展绕过。编排会话的斜杠菜单只列出技能与模板，不会再点到必然失败的命令。

## [0.1.66] - 2026-12-08

### English

- Check the quota for the account signed in to your local Antigravity CLI in Settings → Subagents. See the remaining percentage and reset time for each model group and quota window, and refresh on demand.
- Fixed an app-update failure where a leftover folder from an earlier update (`.update-old`) could not be deleted and the whole update aborted with "ENOTDIR: not a directory". Leftover cleanup is now best-effort: if the stale folder cannot be removed (locked, odd permissions, damaged structure), the updater moves the current app aside under a unique timestamped name and completes the update anyway; leftover variants are swept up again on the next launch. Your installed version was never at risk.

### 中文

- 在「设置 → 子代理」查询本机 Antigravity CLI 当前登录账号的额度，按模型组和额度周期查看剩余比例及重置时间，支持手动刷新。
- 修复自动更新失败：上一次更新遗留的 `.update-old` 目录删除不掉时（被占用、权限异常、结构损坏），整个更新被报错中断（ENOTDIR: not a directory）。残留清理改为 best-effort：删不掉就用带时间戳的唯一名字把当前应用挪开，更新照常完成；残留变体在下次启动时再次清扫。正在使用的版本始终不受影响。

## [0.1.65] - 2026-12-04

### English

- Fixed an app-update failure where a leftover folder from an earlier update (`.update-old`) could not be deleted and the whole update aborted with "ENOTDIR: not a directory". Leftover cleanup is now best-effort: if the stale folder cannot be removed (locked, odd permissions, damaged structure), the updater moves the current app aside under a unique timestamped name and completes the update anyway; leftover variants are swept up again on the next launch. Your installed version was never at risk.
- Check the quota for the account signed in to your local Antigravity CLI in Settings → Subagents. See the remaining percentage and reset time for each model group and quota window, and refresh on demand.

### 中文

- 修复自动更新失败：上一次更新遗留的 `.update-old` 目录删除不掉时（被占用、权限异常、结构损坏），整个更新被报错中断（ENOTDIR: not a directory）。残留清理改为 best-effort：删不掉就用带时间戳的唯一名字把当前应用挪开，更新照常完成；残留变体在下次启动时再次清扫。正在使用的版本始终不受影响。
- 在「设置 → 子代理」查询本机 Antigravity CLI 当前登录账号的额度，按模型组和额度周期查看剩余比例及重置时间，支持手动刷新。

## [0.1.65] - 2026-12-04

### English

- The bundled pi runtime is upgraded to 1.8.0, and the compatibility window now accepts a locally installed pi 1.8.x. Upstream highlights: Pi can talk to MCP servers that reject `initialize` (the stateless MCP 2026-07-28 revision) and follows their tool-list changes; extensions can record usage that session messages do not carry (such as a subagent's run), which the footer's cost and session stats now count; OpenRouter image models served only on `POST /images` are available to codemode image generation. Upstream also fixed long or newline-separated commands running only partly under Git Bash on Windows, two prompts arriving in the same tick both starting a run, and several provider errors that are now retried automatically (Google malformed responses, Bedrock throttling, gateway SSE failures).
- Notes for this upgrade: Desktop starts pi with an explicit session directory, so the upstream change to where new sessions are saved does not apply here, and Desktop's own code and bundled extensions do not use the changed shell-configuration or image-API surfaces. If your own `models.json` pins chat-completions image models with `"api": "openrouter-images"`, rename it to `"openrouter-chat-images"` (the old name now means OpenRouter's `POST /images` endpoint). On Windows, an MCP server `command` with embedded arguments must move them into `args`.

### 中文

- 内置 pi 升级到 1.8.0，并支持本机 pi 1.8.x。上游主要变化：Pi 可以连接拒绝 `initialize` 的 MCP 服务器（无状态 MCP 2026-07-28 修订）并跟随其工具列表变化；扩展可以记录会话消息未体现的用量（例如子代理的运行），页脚费用与会话统计会计入；仅提供 `POST /images` 的 OpenRouter 图像模型可用于 codemode 生图。上游还修复了 Windows Git Bash 下长命令或换行分隔命令只执行一部分、同一时刻到达的两个提问都启动运行，以及多种供应商错误现在会自动重试（Google 响应格式错误、Bedrock 限流、网关 SSE 失败）。
- 升级说明：Desktop 启动 pi 时始终显式指定会话目录，上游「新会话保存位置」的变化在这里不生效；Desktop 自身代码与内置扩展不涉及变更的 shell 配置与图像 API。如果你自己的 `models.json` 用 `"api": "openrouter-images"` 配置 chat-completions 图像模型，请改名为 `"openrouter-chat-images"`（旧名字现在表示 OpenRouter 的 `POST /images` 端点）。Windows 上 MCP 配置里把参数写进 `command` 的写法需要改为放进 `args`。

## [0.1.64] - 2026-12-03

### English

- Optionally hand independent subagent work to the Antigravity CLI on your own machine. Turn on Settings → Subagents → "Prefer local Antigravity subagents" and any delegation that does not name a specific agent runs through the official ACP interface first. If the CLI is missing, fails to start, exits non-zero or times out, the same task is re-run by a normal Pi subagent and the result says so. A finished answer is kept as-is, and a run you stopped is never retried. Agents you name explicitly (such as code-reviewer) always keep their own path. Permission requests follow the session's access mode: full access approves, ask shows a desktop approval card, and auto-edit only lets in-workspace edits through without asking. Sign-in stays entirely with the CLI — Desktop never starts a login, reads credentials or pools accounts. The runner starts through Desktop's bundled node (node.exe on Windows) with the script as an argument, so it works without a node on PATH or an executable .cjs and survives spaces in the install path. The subagent panel now shows the agent's streamed text live while it works and the full answer when it finishes. Stopping a run kills the agent's whole process tree, including helpers the agent itself spawned, and auto-edit permission resolves symbolic links before deciding, so an edit pointing outside the workspace always asks.
- The model catalog now refreshes itself when model configuration changes on disk (for example a project-level provider added by your router, or a provider sign-in from the pi CLI). Orchestrator pair pickers and model lists show new models without clicking "Refresh model catalog".
- The model settings page now scrolls. With the defaults and Orchestrator sections taking vertical space, the provider list and the model detail pane each scroll independently instead of being squeezed into an unreadable strip.
- Orchestration stays out of your way: the role-switch timeline is no longer rendered, and the internal planner/executor phases no longer change your access mode at all. Choosing full access keeps full access for the whole task instead of silently dropping to plan mode (which narrowed the tool list and asked for approval on every extension tool). The planner still only investigates and writes the checklist - that discipline now comes from an invisible role instruction, not from your permission settings. If you choose plan mode yourself, the usual plan-then-approve-then-execute flow is unchanged.
- "Always allow for this project" now actually sticks for extension and MCP tools, so switching out of full access no longer asks the same approval over and over.

### 中文

- 可以把独立的子代理工作交给你本机的 Antigravity CLI。打开「设置 → 子代理 → 优先使用本机 Antigravity 子代理」后，没有点名具体 agent 的委托会先走官方 ACP 接口。CLI 缺失、启动失败、非零退出或超时时，同一任务会由普通 Pi 子代理重跑，并在结果里说明已回退。已完成的答案原样保留，你主动停止的任务不会重试。显式点名的 agent（如 code-reviewer）始终走原路径。权限请求按会话访问模式处理：完全访问直接批准，变更前确认弹桌面审批卡片，自动编辑只放行工作目录内的编辑。登录完全由 CLI 自己管理——Desktop 不发起登录、不读取凭据、不做账号池。runner 改用 Desktop 自带的 node（Windows 下为 node.exe）加脚本参数启动，不依赖 PATH 上的 node 或 .cjs 可执行位，安装路径含空格也能正常运行。子代理面板现在能在运行期间实时显示 agent 的流式文本，完成后显示完整答案。停止运行会终止 agent 的整棵进程树（含它自己拉起的辅助进程）；自动编辑权限先解析符号链接再裁决，指向工作目录外的编辑一律弹审批。
- 模型配置在磁盘上被改写后（例如路由工具新增项目级 provider、pi CLI 登录提供商），模型目录现在会自动刷新。Orchestrator 配对下拉与模型列表无需再点「刷新模型目录」即可看到新模型。
- 模型配置页现在支持滚动。默认项与 Orchestrator 区块占用较多高度时，供应商列表与模型明细各自独立滚动，不再被压缩成难以阅读的一条。
- 编排不再打扰你：对话里不再展示「角色切换时间线」，内部的规划/执行相位也不再改动你的访问模式。选了完全访问就全程完全访问，不会被静默降级成计划模式（那会收窄工具表、并对每个扩展工具反复弹审批）。规划者依然只做调查与写清单——这条纪律改由不可见的角色守则承担，不再动用你的权限设置。你自己选计划模式时，「规划 → 批准 → 执行」流程保持不变。
- 「始终允许本项目」对扩展与 MCP 工具真正生效，切出完全访问后不再被同一个审批反复追问。

## [0.1.63] - 2026-12-03

### English

- Tool loadouts narrowed by plan mode now survive process restarts. The pre-narrow set is persisted to the session transcript and restored on startup or when the mode leaves plan, including self-healing for sessions recorded by older versions. Plan launches no longer pass a `--tools` hard whitelist, so switching the access mode back re-registers write tools.
- Keyboard shortcuts load directly from Desktop preferences when opening, saving, or refreshing the page. Settings snapshots group sessions by project in a single pass to keep settings responsive with large session histories.
- The project folder is now the default scope, not a hard wall. In every mode except full access, reading a file outside the project (or a sensitive one) and calling extension tools such as `create_goal` ask for approval instead of being refused outright — including in plan mode, which previously could not even read `~/.pi/agent/AGENTS.md`. Approving once keeps working for the same target in that session. Writes in plan mode are still refused without asking. `AGENTS.md` is no longer treated as sensitive configuration.

### 中文

- plan 收窄的工具表现在能跨进程重启恢复：收窄前集合持久化进会话转录，启动或切离 plan 时恢复；旧版记录的会话按收窄签名自愈。plan 启动不再传 --tools 硬白名单，切回执行模式即可恢复写工具。
- 打开、保存或刷新快捷键页时直接读取 Desktop 偏好。设置快照改为一次性按项目汇总会话，避免大量历史会话拖慢设置页。
- 项目目录现在是默认范围而不是硬边界。除完全访问外的所有模式下，读取项目外或敏感文件、调用 `create_goal` 等扩展工具都会先弹审批而不是直接拒绝——计划模式也一样（此前在计划模式里连 `~/.pi/agent/AGENTS.md` 都读不了）。允许一次后同会话同一目标不再重复询问；计划模式下的写操作仍然直接拒绝、不弹审批。`AGENTS.md` 不再被当作敏感配置。

## [0.1.62] - 2026-12-02

### English

- Pick the Orchestrator project from a dropdown in Settings → Models. It lists your sidebar projects and any directory that already has its own pair, so you no longer need to switch projects in the sidebar to configure each one. "Other directory…" covers projects not yet opened in Desktop.
- Fix the workbench browser so pages fill the available height instead of leaving a large blank area below.
- Sending a `/goal`, `/sisyphus`, or `/goal-tweak` command no longer leaves its text stuck in the composer. The goal extension starts its own turn without awaiting it, so pi replies `handled` before the turn's `agent_start` arrives; the composer now recognizes these drafting commands by name instead of relying on the event arrival order.
- When the Orchestrator planner keeps revising the plan and the rework limit is reached, the task no longer stops in a blocked state. The planner (decision model) keeps its model, regains the execution permission you granted, and completes the remaining work itself (a new "takeover" phase). It finishes once it stops rewriting the checklist; the role timeline shows "Planner takeover · hands-on".
- A loop guard prevents runaway cost: if the planner keeps rewriting the checklist for three takeover turns, the task ends as blocked with an explicit "takeover stalled" reason instead of looping forever. Stop still wins immediately, and a new message cancels an unfinished takeover.
- Fixed a handoff de-duplication bug where the planner takeover could be silently swallowed because it shared the task/role/revision triple with the preceding review handoff; the de-duplication key now includes the handoff reason.

### 中文

- 在「设置 → 模型」里用下拉框选择要配置 Orchestrator 配对的项目。下拉列出侧栏项目和已单独配置的目录，不必再回侧栏切换会话；从没在 Desktop 打开的目录用「其他目录…」选择。
- 修复工作台浏览器网页只显示顶部一小段的问题，网页现在会填满可用高度。
- 发送 `/goal`、`/sisyphus` 或带参 `/goal-tweak` 后，输入框不再残留已发出的原文。目标扩展不等待自建回合就返回，pi 会在回合的 `agent_start` 到达前先回 `handled`；输入框改为按命令名确定性识别起草命令，不再依赖事件到达顺序。
- Orchestrator 规划者在复核阶段反复修订计划、达到返工上限后，任务不再以「已阻塞」终态停摆：规划者（决策模型）保留原模型、切回你批准的执行权限，亲自完成剩余项（新增「接管」阶段）。它停止改写任务清单即视为完成，角色时间线显示「规划者接管 · 亲自执行」。
- 新增循环护栏：规划者接管后若仍持续改写清单达 3 个回合，任务以明确的「接管停滞」原因转阻塞，而不是无限循环烧钱。停止仍立即生效，发送新消息会取消未完成的接管。
- 修复一个交接去重缺陷：接管 handoff 与上一轮复核 handoff 的任务/角色/版本三元组相同，会被旧去重键静默吞掉；去重键现在包含交接原因。

## [0.1.61] - 2026-11-29

### English

- Configure a separate Orchestrator planner and executor for each project in Settings → Models. A project with its own pair uses it for both new and existing conversations; projects without an override keep using the global pair. Directory symlinks resolve to the same project key.
- If a project model is unavailable, its call stops. Changing the pair or restoring global settings stops the running task, including tool continuations. Use Stop to retrieve queued follow-ups. Your next message uses the updated pair.

### 中文

- 在「设置 → 模型」为每个项目单独配置 Orchestrator 规划者和执行者。新会话和已有会话都使用项目配对，未单独配置的项目继续用全局配对；目录符号链接会归一成同一个项目键。
- 项目模型不可用时，对应调用会停止。修改配对或恢复全局设置会停止当前任务，包括工具调用后的续轮。可点击「停止」取回排队的追问，下一次发送使用新配对。

## [0.1.60] - 2026-11-29

### English

- Select Orchestrator in the model menu of an existing idle conversation. Your draft stays in the composer, and the planner and executor use the conversation history starting with your next message.
- Press Enter on a fully typed `/goal-list` or `/goal-focus` to see the result in the conversation. With several open goals, choose the one to focus.

### 中文

- 已有会话空闲时也可以在模型菜单选择 Orchestrator。输入框会保留草稿，从下一条消息开始，规划者和执行者会接着原来的对话工作。
- 输入完整的 `/goal-list` 或 `/goal-focus` 后按回车，即可在当前会话看到结果。有多个待办目标时可以选择要聚焦的目标。

## [0.1.59] - 2026-11-29

### English

- Choose a planner and an executor in Settings → Models, then select Orchestrator in a new conversation. Each model has its own thinking level. Both work in the same conversation, and you can expand the timeline to see each handoff.
- The planner handles questions on its own. For implementation tasks, the executor works within your chosen permissions and the planner reviews the result. In explicit plan mode, execution waits for your approval of the current plan revision. You can set how often the planner may send work back for revision. The default is twice per task.

### 中文

- 在「设置 → 模型」分别选择规划者、执行者和各自的思考等级，再在新会话的模型菜单中选择 Orchestrator。两个模型共用同一段对话，展开时间线即可查看每次交接。
- 纯问答由规划者直接回答。需要实施的任务由执行者按你选择的权限处理，再由规划者复核。显式计划模式会等待你批准当前版本的计划。每条任务默认最多返工两次，可在设置中调整。

## [0.1.58] - 2026-11-29

### English

- New sessions show the configured project model. If the runtime selects a different provider or model, Desktop shows both before sending the first message. Confirming applies the selection to that session. A model chosen on the new-task page applies once.
- The bundled pi runtime is now 1.7.0, with support for local pi 1.7.x. Third-party extensions that use the removed installation telemetry API need updating.
- Sending `/goal` keeps the composer clear when the command starts its own turn.
- macOS updates validate the staged app before replacing the installed copy. If extraction fails, the dialog offers manual download.
- Added design references for Agent Client Protocol support and public remote access.

### 中文

- 新任务显示项目配置的模型。如果运行时选中的供应商或模型不同，Desktop 会在发送首条消息前列出两者。确认只对当前会话生效。新任务页手选的模型只使用一次。
- 内置 pi 升至 1.7.0，并支持本机 pi 1.7.x。使用已移除的安装遥测 API 的第三方扩展需要适配。
- 发送 `/goal` 并启动起草回合后，输入框保持清空。
- macOS 自动更新先校验暂存的新应用，再替换已安装的副本。解压失败时，弹窗提供手动下载入口。
- 新增 Agent Client Protocol 支持与公网远控的设计参考。

## [0.1.57] - 2026-11-27

### English

#### Changed

- Bundled pi is now 1.6.1. After saving settings in 1.6.1 and returning to 1.6.0, turn cache-miss notices back on if you previously enabled them.

#### Fixed

- The tunnel card clears the previous connection error when the relay reconnects.
- Collapsing the project sidebar gives its width back to the conversation. The title-bar button restores it at its previous width.

### 中文

#### 变更

- 内置 pi 升至 1.6.1。如果你之前开启了缓存未命中提示，用 1.6.1 保存设置后退回 1.6.0，需要手动重新开启该提示。

#### 修复

- 隧道重新连上 relay 后，隧道卡片会清除上一次连接失败的提示。
- 折叠项目侧栏后，聊天区会占用腾出的宽度。点击标题栏的展开按钮即可恢复侧栏原宽。

## [0.1.56] - 2026-11-22

### English

#### Changed

- Bundled pi runtime upgraded from 1.5.2 to **1.6.0** (upstream release 2026-11-20). New GPT-6.2 Astra/Sol models on the `openai`, `azure` and `openai-codex` providers (GPT-6.2 Sol becomes their default), the find tool's path patterns now resolve relative to the search directory, and extension component `render()` output became read-only arrays — only TUI extensions that mutate render output in place are affected, and none of Desktop's bundled extensions do. The local-CLI compatibility window widened to `[0.85.1, 1.7.0)`, so a locally installed pi 1.6.x is accepted. Also carries the upstream `undici` 8.12.4 security updates.

#### Fixed

- Sending a skill command now shows one user message with one folded skill chip, both while the task runs and after chat history refreshes.
- The macOS Dock badge counts each background session with a completion once until you return to the app. Multiple completed turns in the same session no longer inflate the badge count.

### 中文

#### 变更

- 内置 pi 运行时从 1.5.2 升级到 **1.6.0**（上游 2026-11-20 发布）。`openai`/`azure`/`openai-codex` 提供商新增 GPT-6.2 Astra/Sol 模型（GPT-6.2 Sol 成为默认），find 工具的路径模式改为相对搜索目录解析，扩展组件 `render()` 输出改为只读数组——只有会原地修改渲染结果的 TUI 扩展受影响，Desktop 自带扩展均不受影响。本机 CLI 兼容窗口放宽到 `[0.85.1, 1.7.0)`，本机安装的 pi 1.6.x 现在也会被接受。同时包含上游 `undici` 8.12.4 安全更新。

#### 修复

- 发送技能命令后，任务运行中和历史刷新后均只显示一条用户消息，气泡内保留一个可展开的技能标记。
- macOS Dock 角标按有待查看结果的后台会话计数，回到应用前每个会话只计一次，同一会话完成多轮也不会把数字刷高。

## [0.1.55] - 2026-11-18

### English

#### Fixed

- **A skill's full text no longer splays open in the chat while a task is running**: when a `/skill` command is sent, pi expands it into the full `<skill>…</skill>` text and echoes it back before the history refresh confirms the send. During that window the optimistic bubble used to render the raw XML as plain text — pages of SKILL.md flooding the conversation (the folded chip only appeared after reopening the session). The optimistic/received rendering path now applies the same projection as persisted history: the skill text folds into a one-line chip (click to expand) and only the user's instruction stays visible.

### 中文

#### 修复

- **运行中任务不再把技能全文摊在对话里**：发送 `/skill` 命令后，pi 会把它展开成 `<skill>…</skill>` 全文并在历史刷新确认前回推；这个窗口内乐观气泡此前把原始 XML 当普通文本渲染——整页 SKILL.md 刷屏（折叠 chip 只在重新打开会话后出现）。乐观/received 渲染分支现在与落盘投影同一套剥离口径：技能全文折叠为一行摘要（点开可查），用户指令保持可见。

## [0.1.54] - 2026-11-16

### English

#### Changed

- **The workbench panel can now be dragged much wider on large windows** (the browser tab especially needs width for desktop websites): the width cap used to be a fixed 700px, so on a 1920px-wide window the built-in browser topped out at ~699px and desktop sites (min-width 1000px+) always overflowed horizontally. The cap now follows the window: `max(700, 60% of window width)` (1152px at 1920), shrinking windows clamp the saved width back down so the chat area is never squeezed away.

#### Fixed

- **Tunnel failures now show the actual reason instead of a perpetual "Connecting" badge**: when the relay rejects the device (e.g. the saved relay key is no longer valid after a server redeploy), the client retried forever with zero feedback. The per-attempt failure (such as "relay key rejected") is now surfaced in the tunnel status detail, next to the state badge.

- **Subagent sessions no longer leak into the sidebar when their host session file has been deleted**: deleting a main session from the sidebar removes only the `.jsonl` file — the same-named directory with its pi-subagents child runs (`<主会话>/<childId>/run-N/session.jsonl`) stays on disk. The nested-layout parent inference required the sibling `.jsonl` to exist, so orphaned children failed inference and appeared as fake sessions in the sidebar (real-world report 2026-11-15: four `subagent-code-reviewer-…` sessions under a deleted ashare host). Inference now falls back to the first directory on the way up whose immediate subdirectories contain a `run-N/` layer — the pi-subagents fingerprint — so orphaned children stay hidden with `parentSession` pointing at the deleted host path. Plain orphan directories without `run-N` are unaffected (no-mislabeling rule unchanged). Verified against the real sessions directory: all orphan children flagged, zero false positives on top-level sessions.

### 中文

#### 变更

- **大窗口下工作面板可以拖得宽得多**（浏览器 tab 尤其需要宽度放桌面版网页）：宽度上限此前写死 700px，1920 宽的窗口里内置浏览器最多约 699px，桌面版网页（min-width 1000+）必然出现横向滚动。上限改为随窗口走：`max(700, 窗口宽的 60%)`（1920 时为 1152），窗口缩小时已保存的宽度自动回钳，对话区不会被挤没。

#### 修复

- **隧道失败现在显示真实原因，而不是永远「连接 relay 中」**：relay 拒绝设备时（例如服务器重新部署后保存的 relay key 已失效），客户端此前会无限重试且零反馈。每次连接失败的具体原因（如「relay key 被拒绝」）现在会显示在隧道状态徽标旁的详情里。

- **宿主主会话文件被删后，子代理会话不再漏进侧栏**：从侧栏删除主会话只删 `.jsonl` 文件——同名目录里的 pi-subagents 子会话运行目录（`<主会话>/<childId>/run-N/session.jsonl`）留在磁盘上。嵌套布局的父会话推断要求同名兄弟 `.jsonl` 存在，孤儿子会话推断失败后被当成独立会话漏进侧栏（2026-11-15 用户实报：已删 ashare 宿主目录下四个 `subagent-code-reviewer-…` 假会话）。推断现在回退到上溯途中第一个「紧邻子目录含 run-N/ 层」的目录——pi-subagents 专属指纹——孤儿子会话保持隐藏，`parentSession` 指向已删除的宿主路径。无 run-N 的普通孤儿目录不受影响（不误标口径不变）。已对真实会话目录验证：孤儿子会话全部标记、顶层正常会话零误标。

## [0.1.53] - 2026-11-11

### English

#### Fixed

- **Sidebar spinner no longer goes blind for the whole turn when the run gets stuck showing idle**: if the `agent_start` event is missed (event loss or connection-window race), the run stayed "idle" for the entire working turn — no spinner in the sidebar, elapsed time and Stop both broken, while the agent was actually working the whole time (real-world report 2026-11-11: a 165 MB session worked for 3+ hours with no spinner). The stuck-run watchdog now reconciles both directions: an idle run whose session file is still growing is verified against `get_state` (authoritative for the whole turn including long tool executions) and corrected back to running. Genuinely idle sessions are never flipped.

### 中文

#### 修复

- **run 卡「空闲」时侧栏菊花整回合失明的问题已修复**：`agent_start` 事件丢失（事件丢失或连接窗口竞态）后，run 会卡在 idle 状态横跨整个工作回合——侧栏无菊花、计时与停止全失效，而 agent 实际一直在工作（2026-11-11 用户实报：165MB 会话连续工作 3 小时以上无菊花）。卡死看门狗现在做双向对账：会话文件仍在增长的 idle 会话会向 pi 发起 `get_state` 核实（该判据覆盖包含长工具执行在内的整个回合），确在运行即拉直为 running。真空闲的会话绝不误翻。

## [0.1.52] - 2026-11-11

### English

#### Changed

- Bundled pi runtime upgraded from 1.5.1 to **1.5.2** (upstream release 2026-11-10, no breaking changes; the two breaking changes shipped in 1.5.1 were already covered in v0.1.48).

#### Fixed (upstream)

- When a session's working folder was moved or deleted, startup/`/resume`/`/import` now offer **Continue / Fork / Cancel** instead of only continuing: `Fork` copies the session into the current folder as a new session with a new ID, so later resumes no longer ask again.
- Fixed `/import` of a session whose folder no longer exists leaving duplicate copies (`s.jsonl` and `s-1.jsonl`) in the session directory.
- Fixed Anthropic OAuth requests reporting an outdated Claude Code version.

### 中文

#### 变更

- 内置 pi 运行时从 1.5.1 升级到 **1.5.2**（上游 2026-11-10 发布，无 breaking change；1.5.1 携带的两项 breaking change 已在 v0.1.48 处理）。

#### 修复（上游）

- 当会话的工作目录被移动或删除时，启动 / `/resume` / `/import` 现在提供 **继续 / 分叉 / 取消** 三个选项而不是只能继续：选择「分叉」会把会话复制到当前目录并生成新 ID，以后恢复不再反复询问。
- 修复导入工作目录已不存在的会话时，会话目录里残留重复副本（`s.jsonl` 与 `s-1.jsonl`）的问题。
- 修复 Anthropic OAuth 请求上报过期 Claude Code 版本号的问题。

## [0.1.51] - 2026-11-10

### English

#### Fixed

- **Language server diagnostics no longer stay unavailable when the app is launched from Finder/Dock**: a GUI-launched Electron process only inherits the minimal system `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) without Homebrew's bin directories, so shebang-based tools spawned by pi-lens (e.g. `typescript-language-server` via `#!/usr/bin/env node`) failed with `env: node: No such file or directory` and every TypeScript/JavaScript file reported “LSP unavailable” for the whole session. The main process now augments `PATH` once at startup, appending only the common node/bin directories that actually exist on disk (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, …); the change is idempotent, leaves non-macOS platforms untouched, and is inherited by every child process (pi RPC, utility worker, language servers, npm package management). Verified by 8 new unit tests covering minimal-PATH augmentation, missing-directory skipping, idempotency and child-process inheritance.

### 中文

#### 修复

- **从 Finder/程序坞启动时，语言服务器诊断不再全程不可用**：GUI 启动的 Electron 只继承系统最小 `PATH`（`/usr/bin:/bin:/usr/sbin:/sbin`），不含 Homebrew 的 bin 目录，导致 pi-lens 以 `#!/usr/bin/env node` shebang 拉起的工具（如 `typescript-language-server`）报 `env: node: No such file or directory`，整个会话里每个 TypeScript/JavaScript 文件都提示“LSP 不可用”。主进程现在在启动时一次性补齐 `PATH`，仅追加磁盘上真实存在的常见 node/bin 目录（`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin` 等）；操作幂等、不影响非 macOS 平台，并被所有子进程（pi RPC、utility worker、语言服务器、npm 包管理）继承。新增 8 条单测覆盖最小 PATH 补齐、缺失目录跳过、幂等性与子进程继承。

## [0.1.50] - 2026-11-10

### English

#### Fixed

- **Desktop failed to start any session in v0.1.47 ("Cannot read properties of null (reading 'id')"): duplicate task-checklist tool registration**. v0.1.47 made the shared task-checklist plugin (`pi-plan-tool`) a required built-in package, but Desktop's bundled copy of the same tool (`desktop_update_plan`) is registered by the first-loaded policy extension before the npm package loads — its "is it already registered?" probe always misses, so both copies register and pi aborts with a fatal tool-name conflict at extension load time, killing every session at startup. The provider is now decided at launch: when the shared npm package is installed (TUI and GUI must share one implementation), Desktop sets a flag so its bundled copy stands down; if the package is declared but missing on disk, the bundled copy still loads (fail-open) so the checklist tool is never absent. Package registration bookkeeping now also dedupes by package name, so the same plugin is no longer appended twice in different version-range spellings (which had polluted `settings.json`).

### 中文

#### 修复

- **v0.1.47 无法启动任何会话（"Cannot read properties of null (reading 'id')"）：任务清单工具被双注册**。v0.1.47 把共用的任务清单插件（`pi-plan-tool`）列入必选内置包，但 Desktop 自带的同名工具副本（`desktop_update_plan`）由最先加载的策略扩展注册——它「探测同名工具是否已注册」发生在 npm 包加载之前，必然落空，于是两份都注册，pi 在扩展加载阶段抛同名冲突直接退出，每个会话都起不来。现在提供方在启动层判定：装了共用 npm 包（TUI 与 GUI 必须共用同一份实现）时，Desktop 置标记让内置副本让位；包声明了但没装上时内置副本仍然兜底（fail-open），清单工具永不缺席。包注册簿记同时改为按包名去重，同一插件不会再以「带版本范围/裸名」两种写法被追加两遍（此前已污染 `settings.json`）。

## [0.1.49] - 2026-11-10

### English

#### Fixed

- **Subagent internal sessions no longer flood the session list**: since v0.1.41, pi-subagents child sessions whose headers carry a `parentSession` pointer (pi's branched-session semantics) escaped the index's `subagentOf` marker, so hundreds of internal child sessions (e.g. `subagent-code-reviewer-…`) leaked into the desktop sidebar and the phone remote view as fake projects. The nested-path layout now always wins: a session living under `<owner>/<childId>/run-N/` is marked `subagentOf` regardless of its header. The layout inference also now reaches the CLI layout (`<sessions>/--project--/<owner>/<childId>/run-N/`), where the owner file lives inside the project directory instead of the scan root. Your own branched/forked/edited-resend sessions (top-level files with a header `parentSession`) stay visible, unchanged from v0.1.41's intent. Regression: `tests/nested-subagent-session.test.ts` (3 new cases, red on 0.1.47 code).

### 中文

#### 修复

- **子代理内部会话不再成批漏进会话列表**：v0.1.41 起，pi-subagents 子会话的 header 自带 `parentSession`（pi 的 branched-session 语义），导致索引的 `subagentOf` 标记被抹掉，数百个内部子会话（形如 `subagent-code-reviewer-…`）以假项目形式漏进桌面侧栏与手机远控。现在嵌套路径布局无条件优先：凡位于 `<主会话>/<childId>/run-N/` 下的会话一律标记 `subagentOf`，header 不再抵消。路径推断同时覆盖 CLI 布局（`<sessions>/--项目目录--/<主会话>/<childId>/run-N/`，宿主文件在项目目录内而非扫描根下）。你自己顶层的分支/fork/编辑重发会话（header 带 `parentSession`）保持可见，与 v0.1.41 的设计意图一致。回归：`tests/nested-subagent-session.test.ts`（新增 3 条，0.1.47 代码上先红）。

## [0.1.48] - 2026-11-10

### English

#### Changed

- **Bundled pi upgraded to 1.5.1** (upstream released 2026-11-09). Highlights: shell credential commands (`pi auth login/logout`), idle prompt cache warming that keeps eligible caches warm up to 30 minutes between runs, Anthropic message threads that send only new messages per request (fewer tokens on api.anthropic.com), and several gateway compatibility flags in `models.json`. Two upstream breaking changes (grep context-line callback deprecation, omitted empty `tools` array) were reviewed and do not affect any Desktop code path — the compatibility check suite is fully green (2004 tests passed, RPC smoke verified against the bundled 1.5.1 runtime).

### 中文

#### 变更

- **内置 pi 升级到 1.5.1**（上游 2026-11-09 发布）。主要内容：shell 凭据命令（`pi auth login/logout`）、空闲期提示缓存保温（两次运行之间最长 30 分钟）、Anthropic 消息线程（每次请求只发新消息，api.anthropic.com 上显著省 token）、以及若干 `models.json` 网关兼容开关。上游两条 breaking change（grep 上下文行回调废弃、不再发送空 `tools` 数组）逐条核对，均不涉及 Desktop 侧代码路径——兼容验证全绿（2004 项测试通过，RPC 冒烟对内置 1.5.1 runtime 实测）。

## [0.1.47] - 2026-11-09

### English

#### Added

- **Subagent thinking is now readable on demand**: in the subagent detail panel, omitted thinking blocks (previously always shown as the placeholder “[子代理详情省略思考内容]”) can be clicked to load the real reasoning text for that single block. The default collapsed view and transcript payload are unchanged — content is fetched per block only when you expand it (bounded, with a truncation notice for very long thinking), cached for the block, and a readable error is shown if the fetch fails.

#### Changed

- **Projects with running tasks are pinned to the top of the mobile remote page**: the project list used to be sorted only by most-recent activity, so a busy project could hide below newer idle ones. Any project with a running/starting task now stays above idle projects (recent activity still orders items inside each group), and the list re-sorts live when a task starts or stops.

#### Fixed

- **Required plugins survive session restarts and are checked at every launch**: the task-checklist plugin (`pi-plan-tool`, the `desktop_update_plan` tool) is now part of the built-in required package list, and Desktop checks and auto-installs/registers the required list right at startup instead of waiting for the first session. Previously a running pi session could erase your package registrations when it exited (each session writes back its in-memory copy of settings), which made freshly registered plugins vanish minutes later — Desktop now re-registers anything missing immediately after a session process exits, so your plugins stay installed.

### 中文

#### 新增

- **子代理思考内容可按需查看**：子代理详情面板里被省略的思考块（此前只显示占位文案「[子代理详情省略思考内容]」）现在可以点开，单独拉取并展示该块的真实思考内容。默认折叠态与转录载荷完全不变——只有点开时才按块拉取（有界返回，超长会截断并提示），结果缓存在块内，读取失败显示可读错误。

#### 变更

- **手机远控页项目列表：有运行中任务的项目置顶**：项目列表此前只按最近活动排序，正在干活的项目可能被新的空闲项目压到下面。现在任一项目里有 running/starting 任务就排在空闲项目之前（组内仍按最近活动排序），任务开始/结束时列表实时重排。

#### 修复

- **必选插件在会话重启后不再丢失，并且每次启动都会检查**：任务清单插件（`pi-plan-tool`，即 `desktop_update_plan` 工具）现在列入必选内置包；Desktop 在启动时就检查并自动补装/补注册必选清单，不再等第一次会话启动才处理。此前运行中的 pi 会话退出时会把它内存里的旧设置副本整包写回，可能抹掉你的包注册——刚注册的插件几分钟后就消失。现在每个会话进程退出后立即补回缺失注册，插件不会再丢。

## [0.1.46] - 2026-11-06

### English

#### Added

- **Meeting recording mode**: a new "Meeting" tab in the work panel records the local microphone only, in 5-minute segments (8-hour session cap), with an explicit start button and a persistent recording badge. Segments are saved to disk before transcription; a main-process queue transcribes them through the voice model you already configured (2 concurrent, transient failures retried within a 120s budget, auth/format failures kept visible for manual retry). Coverage is tracked per segment, so missing or silent segments are shown instead of being silently folded into the minutes, and stopping waits for every pending segment before finalising. Minutes are generated with map-reduce anchored to segment IDs, leave unconfirmed owners as `null`, and can be exported as Markdown. Before recording, the app states that audio segments go to your configured speech provider and that minutes call the model provider you pick. The existing 5-minute voice input is unchanged.

#### Fixed

- **Markdown files open in the right-hand panel again, with a real preview**: clicking a delivered `.md` link used to hand the file to your default editor (Typora, VS Code, …) instead of showing it in the app. Markdown (`.md` / `.markdown` / `.mdx`) now renders in the Workbench with proper headings, tables and code blocks, and a "Preview / Source" toggle switches to the highlighted source view. "Open in default app" is still one right-click away. `file://` links in a conversation now default to this in-app preview too, falling back to the system app only when no preview is available — so a file link never becomes a dead link.
- **Packaging can no longer silently drop the bundled pi runtime, and a failed packaging step now aborts the build**: the architecture check that ran before packaging was lost when the runtime pre-placement hook was introduced in 0.1.44. The check is back and runs inside the pre-pack hook, and the post-pack hook now fails the build when the runtime target is missing instead of silently skipping the copy.

### 中文

#### 新增

- **会议录音模式**：工作面板新增「会议」页，只采集本机麦克风；显式点击开始，按 5 分钟分段（单次上限 8 小时），录音中显示常驻计时/状态徽标。分段先落盘再由主进程用你已配置的语音模型转写（并发 2；临时错误按 120 秒预算重试，认证/格式失败保留并可手动重试）。逐段维护覆盖统计，缺失/静音段会明确展示，不会被悄悄混进纪要；停止会等待所有待处理分段完成后再收口。纪要按 segmentIds 做 map-reduce，无法确认的负责人写 `null`，并可导出 Markdown。录音前明确提示：音频分段会上传到已配置的语音提供商，纪要会调用你选择的模型提供商。输入框原有的 5 分钟语音不变。

#### 修复

- **Markdown 文档重新在右侧面板显示，并且是真正的预览**：此前点击交付的 `.md` 链接会把文件交给系统默认编辑器（Typora、VS Code 等），而不是在应用内显示。现在 Markdown（`.md` / `.markdown` / `.mdx`）在工作台里渲染排版，标题、表格、代码块都是真实样式，顶部「预览 / 源码」可切到带语法高亮的源码视图。「用系统默认应用打开」仍可通过右键使用。对话里的 `file://` 链接也默认进这个应用内预览，只有无法预览时才退回系统应用——文件链接不会变成死链。
- **打包不会再静默丢掉内置 pi runtime，打包步骤失败会直接中断构建**：0.1.44 引入 runtime 预放 hook 时，丢掉了打包前的架构校验。现在校验回到打包前 hook 中执行；打包收尾发现 runtime 目标缺失时会直接失败，而不是静默跳过复制。

## [0.1.45] - 2026-11-05

### English

#### Fixed

- **0.1.44's Windows installer was still missing the bundled pi runtime**: the packaging hooks placed the runtime at the macOS-only path (`<app>.app/Contents/Resources`), so the Windows NSIS installer — which packs from `win-unpacked/resources` — never saw it. The hooks now handle both layouts; this release's Windows installer was verified to contain the full bundled pi 1.5.0 runtime. 0.1.39–0.1.44 Windows installers are affected; mac installers from 0.1.44 onward are fine.

### 中文

#### 修复

- **0.1.44 的 Windows 安装包仍然缺少内置 pi runtime**：打包 hook 把 runtime 放在了 macOS 专有路径（`<app>.app/Contents/Resources`），而 Windows NSIS 安装包从 `win-unpacked/resources` 取内容，从未看到它。hook 现在同时处理两种布局；本版本的 Windows 安装包已验证包含完整的内置 pi 1.5.0 runtime。0.1.39–0.1.44 的 Windows 安装包受影响；mac 安装包从 0.1.44 起已正常。

## [0.1.44] - 2026-11-05

### English

#### Fixed

- **0.1.43's installers were still missing the bundled pi runtime**: the first fix attempt appended a post-packaging sync step, but the mac zip/dmg and Windows installer are generated *inside* electron-builder — a step that runs afterwards can only repair the unpacked directory, not the installers. The runtime is now placed into the app before packaging (beforePack hook) and verified after it (afterPack hook), so the installer generation itself sees a complete runtime. This release's mac zip/dmg and Windows installer were verified to contain the full bundled pi 1.5.0 runtime. Versions 0.1.39–0.1.43 installers are affected and should not be used for fresh installs without a local pi CLI.

### 中文

#### 修复

- **0.1.43 的安装包仍然缺少内置 pi runtime**：第一次修复在打包之后追加了同步步骤，但 mac zip/dmg 与 Windows 安装包是在 electron-builder **内部**生成的——之后跑的同步只能修复解包目录，救不了已封箱的安装包。现在改为：打包前（beforePack）把完整 runtime 预放进应用、打包收尾（afterPack）校验缺失即补齐，让安装包生成时看到的就是完整 runtime。本版本的 mac zip/dmg 与 Windows 安装包已验证包含完整的内置 pi 1.5.0 runtime。0.1.39–0.1.43 的安装包都有问题，本机没有 pi CLI 的全新安装请勿使用。

## [0.1.43] - 2026-11-05

### English

#### Fixed

- **Installers since 0.1.39 shipped without the bundled pi runtime**: a packaging regression introduced by the electron-builder 26.18 upgrade silently dropped the entire `pi-runtime/node_modules` directory from installers — the mac zip shrank from 228 MB to 124 MB and a bundled-pi launch failed with "runtime incomplete". Users who have a locally installed pi CLI never noticed, because Desktop prefers the local CLI when its version is supported; only fresh installs with no local pi were affected. 0.1.39–0.1.42 installers on the Releases page are affected; this release restores the runtime (the packaged app now self-checks the bundled pi after packing, and the packaging pipeline appends an explicit runtime sync step), so fresh installs get a working bundled pi again. If you installed 0.1.39–0.1.42 and pi fails to start inside Desktop, please update.

### 中文

#### 修复

- **0.1.39 起的安装包没有内置 pi runtime**：electron-builder 升到 26.18 引入的打包回归，静默丢掉了整个 `pi-runtime/node_modules` 目录——mac zip 从 228 MB 缩到 124 MB，内置 pi 启动会报「运行时不完整」。本机装有 pi CLI 的用户不会察觉（Desktop 在版本兼容时优先用本机 CLI），只有全新安装、本机没有 pi 的用户受影响。Releases 页面上 0.1.39–0.1.42 的安装包都有此问题；本版本恢复了 runtime（打包后对内置 pi 做自检，打包流水线追加显式的 runtime 同步步骤），全新安装重新可用。如果你装的是 0.1.39–0.1.42 且 Desktop 里 pi 无法启动，请更新到本版本。

## [0.1.42] - 2026-11-05

### English

#### Changed

- **Bundled pi upgraded to 1.5.0**: this release brings upstream's extension update changelogs (see what changed in your installed extensions on the next fresh launch), faster streaming for large tool calls and code-heavy answers, custom self-update commands (`PI_SELF_UPDATE_COMMAND`), and GPT-6.1 Terra support with a 500K Codex context window.

  Upstream also changed how tool arguments are validated (now on `@earendil-works/pi-schema` instead of TypeBox). Desktop itself is unaffected — full test suite, RPC smoke against the bundled runtime, and the environment compatibility window all pass — but third-party extensions that rely on TypeBox-only features (such as `Type.Refine()`, `Type.BigInt()` or codecs) in their tool parameters may see validation changes after this update. The local-CLI compatibility window was widened to `[0.85.1, 1.6.0)` so a locally installed pi 1.5.x is accepted.

### 中文

#### 变更

- **内置 pi 升级到 1.5.0**：本次带来上游的扩展更新日志（下次全新启动时可看到已装扩展改了什么）、大工具调用与代码密集回答的流式渲染加速、自定义自更新命令（`PI_SELF_UPDATE_COMMAND`），以及 GPT-6.1 Terra 支持（Codex 通道 500K 上下文）。

  上游同时改了工具参数的校验方式（从 TypeBox 换成 `@earendil-works/pi-schema`）。Desktop 自身不受影响——全量测试、针对内置 runtime 的 RPC 冒烟、环境兼容窗口全部通过——但如果你装了依赖 TypeBox 专有特性（如 `Type.Refine()`、`Type.BigInt()`、codec）声明工具参数的第三方扩展，这次更新后可能看到校验行为变化。本机 CLI 兼容窗口已放宽到 `[0.85.1, 1.6.0)`，本机安装的 pi 1.5.x 现在也会被接受。

## [0.1.41] - 2026-11-03

### English

#### Fixed

- **The phone remote page no longer shows a blank "needs your confirmation" box that cannot be answered**: with a third-party `ask_user_question` plugin installed, Desktop needs the plugin's `tool_execution_start` to turn its native questionnaire into a proper card. When that start never arrived (session started before the plugin was installed, or the tool call was interrupted), the raw request fell through to the generic dialog path and was pushed to the phone as an empty card whose placeholder held the plugin's internal protocol — clicking it did nothing, because Desktop never really answers it. Such requests are now recognised and cancelled with an explicit reply to the plugin, so its prompt returns immediately instead of hanging. The check is deliberately conservative: oversized questionnaires (which must be shown to you as-is) and anything not clearly a questionnaire keep the old behaviour of going through the generic dialog.

- **Manual context compaction could leave the session stuck on "Working for 9:55" with no way out**: on large sessions compaction is slow (a 518 MB session took over two minutes) and the request often times out or fails. Desktop marked the session as running when compaction *started*, but the end event only cleared the "compacting" flag — it never restored the idle state. The elapsed timer kept counting, sending/retry/reload were all blocked, and Stop could not break out. Now the session returns to idle the moment compaction ends, success or failure, and the timer freezes as "Took X".

#### Changed

- **Web links in a conversation now open in the sidebar browser instead of kicking you out to Chrome/Safari**: clicking an `http(s)` link — in replies, tool output, thinking blocks or plan documents — opens a new tab in the right-hand Workbench browser (the panel pops open automatically the first time). Each click gets its own tab, so the page you were reading stays put. Right-click any link for a menu with "Open in sidebar browser" (default) and **"Open in system browser"** when you actually want the full browser. Links still fall back to the system browser whenever the sidebar panel is not available, so nothing ever becomes a dead link. Non-web links (`file://` deliverables etc.) behave exactly as before.

### 中文

#### 修复

- **手机远控页不再弹出「需要你的确认」+ 空白输入框且点了没反应**：装有第三方 `ask_user_question` 插件时，Desktop 需要该插件的 `tool_execution_start` 才能把原生问卷转成正常卡片。当这个 start 没到（会话早于插件启动、或工具调用被中断），原始请求会落到通用对话框分支，并被原样推到手机端——占位符里装的是插件内部协议，用户只看到空白框，而点了也没用，因为 Desktop 根本不会真的应答它。这类请求现在会被识别并取消，同时给插件明确答复，让它的提问立刻返回而不是一直挂着。判定刻意保守：超大问卷（本就该原样给用户看）与认不出形态的请求，仍走通用对话框原样透传。

- **手动压缩上下文后不再永久卡在「已工作 X」且关不掉**：在大会话上压缩耗时很长（实测 518 MB 会话要 2 分多钟）时，压缩请求容易超时或失败，而 Desktop 只有在压缩「开始」时把会话标成运行中、结束事件到达时却只清掉「正在压缩」的标记，没有把运行状态收回来。结果是计时条一路涨、发送/重试/重载全被挡住、点停止也解不开。现在压缩一结束（无论成功失败），会话立刻回到空闲并把计时定格为「用时 X」。

#### 变更

- **对话里的网页链接改为在右侧工作台浏览器打开，不再直接甩给系统浏览器**：点击回复、工具输出、思考块或计划文档里的 `http(s)` 链接，会在右侧工作台的浏览器里新增一个标签页（第一次点击时工作台会自动弹出）。每次点击各开一个标签，正在看的页面不会被顶掉。右键任意链接可用菜单选择「在侧栏浏览器中打开」（默认）或**「用系统浏览器打开」**（确实想用 Chrome/Safari 时）。侧栏面板不可用时仍会退回系统浏览器，链接不会变成死链。非网页链接（`file://` 交付文件等）行为完全不变。

## [0.1.40] - 2026-11-02

### English

#### Added

- **Remote control over the internet (public tunnel)**: control your desktop from anywhere, not just the same LAN. The desktop dials out to a self-hosted relay over WebSocket (no inbound ports, works behind NAT); a phone/terminal connects to the same relay and traffic is forwarded bidirectionally. Relay is a small Go service ([pi-tunnel-relay](https://github.com/xiaoliu10/pi-tunnel-relay), port 8443, single-user self-hosted). Setup is two fields in Settings → Remote: relay address + key. Status badge shows connecting / waiting / connected; enabling the tunnel auto-starts the LAN remote server it forwards to. The relay key is encrypted with the OS keychain (Electron safeStorage) and never stored in plaintext.

- **One-time pairing codes for LAN remote control**: connecting a phone now uses a 6-digit pairing code (120 s TTL, single use) that exchanges for a 12-hour session, instead of a permanent 32-hex token living in the QR URL. Five wrong attempts lock pairing for 5 minutes; codes rotate on restart. The long-lived token still works during the migration window.

- **Phone remote page with a QR code**: once the tunnel is connected, the main pairing card shows a public QR code (auto-refreshed every 50 s) that works on any network — no need to find a second card. The relay serves a self-contained mobile page (embedded in the Go binary, no extra hosting), so a phone browser can list sessions, open one, stream replies live, send messages and stop a running task.

#### Changed

- **One handoff tool instead of two**: `desktop_handoff` and `session_handoff` did the same job through the same reserved channel — `session_handoff` was a strict superset (it also reaches plain-conversation sessions, deduplicates candidates and enforces idempotency). With both registered, the model had two nearly identical tools to pick from and could choose the weaker one. The duplicate `desktop_handoff` tool is removed; Desktop keeps its full reach, including reconnecting a disconnected session, because `session_handoff` uses the same main-process bridge.

#### Fixed

- **A session is no longer hidden from the mobile remote control just because it was branched**: editing/retrying or compacting a conversation creates a new session file whose header records the original as `parentSession` — the same field pi's subagents use. Desktop treated both as "internal", so such sessions vanished from the phone list (and from the sidebar when no run was attached) even though you were actively using them. The filter now keys on the real subagent marker (inferred from the nested `…/<session>/<childId>/run-N/` layout), keeping your own branched sessions visible.

- **Queued handoffs were silently lost**: when the target session was busy, a handoff reported `queued` but only lived in the recipient plugin's memory — invisible in any UI, discarded on restart, and never delivered if the session stayed busy. Queued items are now persisted immediately (`session-handoff-queued`), restored and retried on the next session start, deduplicated by `idempotencyKey`, and surfaced with a notification. The sender now reports `delivered` / `queued-not-delivered` / `duplicate` instead of a bare `queued`.

- **The handoff plugin could disappear entirely**: a `pi` process writing back a stale settings snapshot could drop the plugin registration, leaving sessions with no `session_handoff` tool at all. It is now part of the built-in package list, so it is restored on every launch.

- **Windows: a locally installed `pi` (npm) is now detected and launched**: Desktop previously rejected every Windows local CLI outright. Root cause (verified on real Windows, Node v22.11.0): npm installs a `.cmd` wrapper and Node refuses to spawn a `.cmd` without a shell since CVE-2024-27980 (`EINVAL`). Desktop now resolves the wrapper to its real `node.exe` + `cli.js` pair and launches that directly with `shell: false`, which also handles paths with spaces such as `C:\Program Files\nodejs`.

### 中文

#### 新增

- **公网远程控制（隧道中转）**：不在同一局域网也能用手机控制桌面。桌面主动外连自建 relay（WebSocket 出站连接，零入站端口，NAT 后可用）；手机/终端连同一 relay，流量双向转发。relay 是一个小型 Go 服务（[pi-tunnel-relay](https://github.com/xiaoliu10/pi-tunnel-relay)，端口 8443，单人自托管）。设置 → 远程控制只需填两个字段：relay 地址 + key。状态徽标显示连接中/等待终端/已接入；启用隧道会自动拉起它转发所用的 LAN 远控服务。relay key 经系统钥匙串（Electron safeStorage）加密落盘，不存明文。

- **LAN 远控改用一次性配对码**：手机接入改为 6 位数字配对码（120 秒有效、用后即焚）换 12 小时会话，不再是二维码 URL 里长驻的 32 位 hex 永久 token。错 5 次锁 5 分钟；重启换码。长期 token 迁移期仍可用。

- **手机远控页 + 二维码**：隧道连上后，主扫码卡直接显示公网二维码（每 50 秒自动续期），任意网络都能扫，不用再找第二张卡。远控页由 relay 自托管（内嵌在 Go 二进制里，无需额外部署），手机浏览器打开即可查看会话列表、进入会话看实时回复、发消息、停止运行中的任务。

#### 变更

- **交接工具从两个收敛为一个**：`desktop_handoff` 与 `session_handoff` 走同一条保留通道做同一件事，后者是严格超集（还能触达普通对话会话、消重候选、强制幂等）。两个都注册时，模型面对两个几乎同名的工具容易选到能力更弱的那个。现已删除重复的 `desktop_handoff` 工具；Desktop 端能力不减，包括重连已断开的会话，因为 `session_handoff` 用的是同一个主进程桥。

#### 修复

- **手机远控不再因为「分支」把会话藏起来**：在会话里编辑重发或压缩上下文，pi 会生成一个带 `parentSession` 的新会话文件——这和子代理内部会话用的是同一个字段。此前 Desktop 把两者都当「内部会话」过滤，导致你正在用的会话从手机列表里消失（没有活跃 run 时侧栏也会看不到）。现在过滤只看真正的子代理标记（从嵌套目录 `…/<会话>/<childId>/run-N/` 推断），你自己分叉出来的会话正常显示。

- **排队的交接会静默丢失**：目标会话忙时，交接虽然报 `queued`，实际只存在于收件方插件的内存里——任何界面都看不到，重启即丢，会话一直忙就永远不投递。现在排队项会立即落盘（`session-handoff-queued`），下次会话启动自动恢复重投，按 `idempotencyKey` 去重，并给出通知提示；发送方也会明确区分「已送达 / 已排队但未送达 / 重复」。

- **交接插件可能整个消失**：某个 `pi` 进程用旧快照写回设置时会把插件注册抹掉，导致会话里连 `session_handoff` 工具都没有。现已纳入内置包清单，每次启动都会自动补回。

- **Windows 下本机安装的 `pi`（npm）现在能被检测并启动**：此前 Desktop 直接判定 Windows 本地 CLI 一律不支持。根因已在真实 Windows（Node v22.11.0）实测确认：npm 装的是 `.cmd` 包装器，而 Node 自 CVE-2024-27980 起禁止在不带 shell 的情况下启动 `.cmd`（`EINVAL`）。现在会把包装器解析出真实的 `node.exe` + `cli.js` 并直接启动（`shell: false`），`C:\Program Files\nodejs` 这类含空格路径同样可用。

## [0.1.39] - 2026-10-29

### English

#### Added

- **Session handoff now works between TUI and GUI**: a new portable `session_handoff` plugin (`extensions/session-handoff/`) is shared by both interfaces. It discovers active local sessions by project and delivers a self-contained task; a busy target is queued instead of interrupting its current turn. Desktop sessions keep `desktop_handoff` as well, so a disconnected Desktop session can still be reached by reconnecting it through the main process.

#### Changed

- **Sending while compaction is running is now completely silent**: no error banner and no inline card. The text returns to the composer and you resend when compaction finishes.

- **Errors now show as a small banner above the composer** instead of a full-width red bar, and they clear themselves once the session recovers (next turn starts or compaction finishes). Manual dismiss is still available as a fallback.

#### Fixed

- **Idle sessions could not be discovered for handoff**: a session whose transcript has not been flushed yet no longer fails to register because its path does not exist yet.

- **Liveness probing was mistaken for a real delivery**: a dedicated `/ping` route now answers probes without consuming a queued handoff.

- **A closed session could impersonate a usable target**: descriptors and probe responses both carry an instance id, so only the same instance counts as online.

- **Remote control search box was locked after a connection failure**: the phone remote-control page hard-disabled the project/task search input until `/api/state` succeeded, so an expired QR code left a dead UI that showed "connection failed" but refused typing. Search only reads locally loaded sessions, so it no longer depends on network state.

- **Slash-skill messages no longer show as two bubbles**: sending `/skill:<name> …` used to leave the raw typed text stuck as a second message next to the expanded skill entry. Desktop now recognizes the persisted expansion and renders only the final version (skill chip + text).

- **Cancelling a scheduled task by name silently did nothing**: `desktop_schedule(action:"cancel")` passed the caller's identifier straight into an id-only filter, so passing a task **name** (the only identifier `list` exposes) matched nothing while still answering "deleted". The task stayed in `automations.json` and kept firing on schedule. The target is now resolved by exact id first, then by unique name; an ambiguous or unknown identifier returns `ok:false` with the candidate tasks instead of a false success, and a successful cancel reports which task was removed.

### 中文

#### 新增

- **会话交接可在 TUI 与 GUI 之间互通**：新增可移植 `session_handoff` 插件（`extensions/session-handoff/`），GUI 与 TUI 共用同一实现，按项目发现本机活跃会话并投递自包含任务；目标忙碌时排队，不打断当前回合。Desktop 会话同时保留 `desktop_handoff`，目标未连接时经主进程重连续聊会话后投递。

#### 变更

- **压缩上下文时发送不再弹出任何提示**：不显示错误横幅，也不显示对话内错误卡；正文退回输入框，压缩结束后直接重发即可。

- **错误提示改为输入框上方的小横幅**：不再是满宽大红条；会话恢复（下一轮开始 / 压缩结束）后自动消失，不再需要手点关闭（手动关闭保留为兜底）。

#### 修复

- **空闲会话无法被交接发现**：会话文件尚未落盘时不再因路径不存在而放弃注册。

- **探活被当作真实投递**：新增专用 `/ping` 路由，探测不再消耗排队中的交接。

- **端口复用让已退出会话伪装成可用目标**：描述符与探活应答均携带实例 ID，只有同一实例才算在线。

- **远程控制页搜索框不再被连接失败锁死**：此前搜索框一直禁用直到 `/api/state` 成功，二维码失效时页面显示「连接失败」却无法输入。搜索只读本地已加载的会话，与网络状态无关——现在静态页面不再写死禁用，连接失败分支也会显式恢复输入能力。

- **/skill 命令消息不再出现两条重复气泡**：发送 `/skill:<名称> <正文>` 时，原始输入气泡会一直挂在展开后的技能消息旁边。Desktop 现在能识别落盘的展开内容，只保留最终版本（技能 chip + 正文）。

- **按任务名取消定时任务会假报成功**：`desktop_schedule(action:"cancel")` 原先只按 id 过滤，而 `list` 只暴露任务名——调用方传名字时一条都匹配不到，却仍返回「已删除」。任务留在 `automations.json` 里继续按计划触发。现在先按 id 精确匹配，未命中再按唯一 name 匹配；匹配到多个或找不到时返回 `ok:false` 并附上候选任务，不再假装成功；删除成功会回报具体删除了哪一个。

## [0.1.38] - 2026-10-27

### English

#### Fixed

- **Local file links in chat did nothing when clicked**: assistant-delivered `file://` links (PNG/PDF/HTML) had their href stripped by react-markdown and clicks only understood http(s). Documents now open in the default app, others reveal in Finder (executables never run); UNC network shares and executables inside `.app` bundles are refused.
- **"Cannot submit a prompt while compaction is in progress" no longer sticks**: this transient rejection now shows inline in the conversation and disappears once compaction finishes; real failures still use the global banner.

#### Added

- **HTML delivery files render in the workbench**: `.html`/`.htm` render by default in a sandboxed iframe (no same-origin access), with a render/source toggle and a system-open entry.

### 中文

#### 修复

- **聊天里的 file:// 交付文件链接点了没反应**：assistant 交付的本地 PNG/PDF/HTML 链接此前 href 被 react-markdown 剥掉、点击只认 http(s)。现在文档型文件用系统默认应用打开，其他类型在 Finder 中显示（可执行文件不会因此运行）；网络共享（UNC）与 .app 包内可执行文件一律拒绝。
- **「压缩上下文进行中无法发送」不再一直挂在页面顶部**：这类临时拒发改为显示在对话流末尾，压缩结束后自动消失；真实失败仍走全局错误横幅。

#### 新增

- **工作台可直接渲染 HTML 交付文件**：`.html`/`.htm` 默认按渲染效果展示（sandbox iframe，无同源），可切「渲染/源码」，并提供「系统打开」。


## [0.1.36] - 2026-10-26

### 新增
### 修复
- **检测到新版本时更新横幅会让整个应用白屏崩溃**：横幅文案误用了仅主进程才有的 `process.platform`，一旦检测到新版本即 ReferenceError 崩掉整棵渲染树。已改用浏览器平台探测。同时主进程为所有窗口补充导航取证日志（导航起点、页内跳转、渲染进程异常），「窗口整页显示源码」这类偶发问题下次复发可直接定位根因。
- **跨会话交接（`desktop_handoff` 工具）**：在一个会话里发现的问题可以直接交给另一个项目负责的会话继续——默认复用目标项目下未归档、最近活跃的会话（可显式指定），目标空闲立即开始、运行中自动排队、未连接则先重连；项目级记忆/权限随目标会话隔离，不再需要靠临时文件人工转交。支持先查询候选会话（list）与幂等去重。

## [0.1.35] - 2026-10-23

### 新增
- **自定义提供商一键查询模型列表**：设置 → 模型里填好 Base URL 和 API Key 后，点「查询模型列表」直接拉取该提供商的 `/models`，下拉自动填充，不再需要手动抄写模型 ID；自动过滤 embedding/whisper 等非对话模型。
- **输入框支持 `/new` 命令**（pi CLI 同款）：输入 `/new` 直接开始新任务；`/new 附带文字` 会把这句话带进新任务的输入框作为首句草稿，已添加的附件保留。命令不再被当成普通消息发给模型。
- **对话文件路径直接预览**：点击消息中的内联代码文件路径或 Markdown 本地文件链接，可在右侧查看文件完整内容；带行号的引用可定位到对应行，文件不存在时明确提示。无需从工具卡或文件列表绕路打开。

### 修复
- **IM 渠道手动配置表单重新排版**：改为纵向卡片布局，输入框不再挤压溢出，通知场景合并为一张卡片，原生复选框换成与全局一致的开关样式。
- **消息里的网页链接不再把整个应用打回首页**：外链点击改为调用系统浏览器打开（此前会导航掉主窗口、丢掉当前会话视图），链接统一带下划线提示可点。
- **插件市场搜索「搜正主只出 fork」**：搜索匹配改用原始包名（此前显示名剥掉 `pi-` 前缀导致 pi-lens 等正主搜不到、只剩 fork）。
- **模型已恢复输出却仍显示「等待模型响应」**：重试后的正文、思考或工具调用恢复时立即隐藏重试状态条，不再误导为仍在等待；任务继续执行，重试组数和预算不重置。若再次失败，重试状态恢复显示，最终失败详情仍保留。
- **定时任务重复执行、开出两个会话**：一个创建请求可能落两个完全相同的任务（模型重试/重复调用 desktop_schedule 时无幂等拦截），到点同时触发——旧逻辑里「同项目已有自动化在跑就新开隔离会话」的互斥分支让后触发的那个开了独立会话，就出现一个接原会话、一个独立会话各跑一份。现在：①完全相同的创建指令直接返回已有任务不再重复落库；②默认复用模式下，同项目并发的多个自动化改投进同一会话串行执行（前一个收尾后才轮到下一个），不再为互斥新开会话；明确选「独立新会话」的任务行为不变。
- **一个会话换模型，另一个会话的模型也跟着变（偶发）**：模型选择此前是全局单值草稿，不按会话隔离——在未连接的会话（刚重启、会话被腾位、新任务页）里选模型后，切到别的会话会显示这个选择，发送时还会真的把该模型下发过去。现在模型草稿按会话归属隔离，与文字草稿同机制；运行中选择的模型也会记住，会话被腾位重连后沿用你最近一次选择，不再回退默认或串到别的会话。

## [0.1.34] - 2026-10-21

### 优化
- **启动到会话列表展示从约 7 秒降到约 0.1 秒**（实测 399 个会话 / 1.2GB）：新增持久化「项目→会话标题」元数据快照（`session-meta.json`，约 290KB），启动先读快照立即渲染侧边栏，全量发现延后到后台只做文件指纹校验——未变文件不再读全文解析，新增/删除/改名才纠正；点开具体会话时才按需解析完整内容。快照损坏自动回退冷扫，正确性不降级。

### 修复
- **任务结束后计时器仍空转约两分钟**：此前停止计时完全依赖 `agent_settled` 事件，它一旦在事件流里丢失，只能干等静默满 120 秒的兜底。现在收到 pi 每个回合结束必发的 `agent_end` 后立即向 pi 核实一次，确认真空闲（不在流式/压缩/有待发消息）就马上停止计时并收口，真还在跑则不动；120 秒兜底保留。等待审批、停止未确认、重试握手中等场景均不会误收口（PR #152）。
- **大会话点「更早的消息」补拉几页后再点没反应、计数回弹**：会话处于活跃状态时，每个流式事件都会触发后台历史刷新，而该刷新写死只取最后 500 条，把你刚补拉到的 1000/1500 条整体冲回尾部 500 条。现在后台刷新会记住你已展开到的位置（以当前最旧条目为锚点保持窗口），已补拉的更早内容不再丢失，尾部新消息照常追加（PR #153）。

## [0.1.33] - 2026-10-21

### 修复
- **0.1.32 重启后会话点开历史空白**：三个打包连环问题叠加——①索引 worker 的入口和依赖文件打在 asar 里，Electron utilityProcess 无法从 asar 内启动（EACCES 反复重启后放弃）；②手工列的解包清单漏了 8 个传递依赖（MODULE_NOT_FOUND）；③utilityProcess 父→子方向的消息带 MessageEvent 包装，worker 把它当裸消息读导致全部请求被静默丢弃。现在目录级解包整个 worker 闭包、入口路径重写到解包目录、消息包装按 Electron 实测语义解包，`PI_SMOKE=1` 走完整生产链路验证 worker 正常启动并完成冷扫。

## [0.1.32] - 2026-10-20

## [0.1.32] - 2026-10-20

### 修复
- **外部会话点进去一直是旧内容，必须发一条消息才刷出中间的对话**：这类会话（在终端 pi 里开始、之后在 Desktop 续聊过）有两份文件——原始快照和 Desktop 续聊副本。此前只有「发送」会切到副本，「打开/阅读」仍读原始快照，于是每次点进来都停在断开时的位置，上下翻页也拿不到后续内容。现在打开时按同一个只读规则解析该会话应该读哪份历史（最新的续聊副本或链尾），直接展示已有内容：不启动模型、不发消息、不改写会话文件。导航历史里替换当前条目而不是多压一级，未发送的草稿跟着搬过去；双方已有草稿时合并保留文本与附件。已连接会话编辑重发后仍复用原运行连接，但历史读取实际延续文件，发送后不会跳回旧快照。若预热被跳过（归档/连接数已满/环境不可用/连接失败），阅读路径同样能拿到正确历史。
- **子代理计时数据链缺陷（PR #149 独立审查修复）**：普通 async 单跑/工作流卡片仍拿不到起点（生产者不透传 status.json 的真实 startedAt）；orphan 终态因顶层状态恒 unknown 丢失「用时」；workflow 把父工作流整体起点冒充每个子任务起点（兄弟任务各差数十秒）。现在：校验成功的 record 透传真实起点，orphan 顶层状态与指针路径同口径（幽灵降级仍不算完成），每个子任务只用自己 status.json 的已验证时钟（无验证时间不显示、绝不拿父时间兑底）；逆序消息的非法 endedAt 会被显式移除而不是原样渲染。新增真实 recover→投影→SSR 计时 DOM 回归（`tests/subagent-elapsed-ssr.test.ts`）。
- **子代理详情的「已工作 / 用时」计时消失**：0.1.31 修「已工作 49 万小时」（把缓存版本号误当时间戳）时，把转录消息缺失的时间戳整个留空，渲染层拿不到开始时刻就不渲染计时条。现在用主进程 status.json 快照里的**真实**开始/结束时刻补齐：运行中显示「已工作」，已结束显示「用时」；快照没有合法时间时仍不计时，绝不拿版本号或当前时间编造。
- **界面卡顿的一个主进程侧根因：每次 IPC 调用都把业务干了两遍**（自 0.1.30 起）：`local-pi:*` 的统一入口原来是「先执行一次业务 → 再校验来源 → 校验通过后又执行一次」，合法的同步调用因此全部双跑（历史/会话列表这类同步热路径的主进程开销直接翻倍，写操作也可能落地两次），而慢调用计时只覆盖第一次执行，日志看不出真实耗时。现在授权在任何业务执行之前完成，业务严格只跑一次；同步值 / Promise / 抛错 / rejection 四种返回语义原样保留，计时每次调用恰记录一次（含失败路径）且记录失败不再影响业务。
- **来源校验可被异步调用绕过**（同上，自 0.1.30 起）：旧入口对返回 Promise 的 handler 提前 `return`，永远走不到校验行——非主窗口来源的异步调用照样能拿到结果并产生副作用；同步调用也会先执行一次业务才拒绝。现在非法 sender / 非主 frame / 窗口缺失三种情况一律在执行前拒绝，业务零执行（`tests/ipc-entry.test.ts` + 真实 Electron smoke 钉住）。两处都是 0.1.30 的计时埋点（`a1c4f7c`）把原本「先校验 → 再 `return fn(...args)`」的入口包住后引入的；本修复恢复原语义并保留埋点。

### 性能
- **会话索引整体搬出主线程（打字/鼠标转圈的架构性根因）**：目录遍历、会话文件读取解析、分支维护、全文搜索、大纲聚合与子代理状态恢复，原先全部同步跑在 Electron 主线程上，主线程一被占住，输入与鼠标就变成转圈。现在这些工作在一个独立的 utility process 里完成，主进程只保留两份**有界镜像**（会话元数据列表 + 每个已订阅会话最近 256 条/4MB 的分支尾窗）。同一台机器、同一份真实数据（367 个会话 / 1.1GB，最大单文件 210MB）实测：冷启动全量扫描的 6.7 秒工作量仍在，但**主线程最大事件循环延迟从整段阻塞降到 7.5ms**；读最大会话的一屏历史 14ms；200 次侧栏元数据同步读合计 1ms。不变量：全量无损会话内容永不跨进程回主进程（历史走尾窗+投影、手机端走分页、搜索/大纲/子代理恢复在 worker 内算完只回有界结果、fork 副本直接在 worker 内落盘）。worker 意外退出按 200ms/1s/3s 退避最多重启 3 次，重启窗口内同步读一律 fail-closed（抛"会话不可用"），绝不返回崩溃前冻结的旧分支。
- **减少会话索引的重复解析负担**：会话目录中的非 pi `.jsonl` 内容未变时，全量扫描、文件监听和轮询不再反复读取解析（实测同一数据集热扫 449ms → 45ms，此前每轮有 211 个非会话文件被重复读取解析）；补齐会话头、改写、替换或重新创建后仍会重新识别，暂时读取失败仍可重试。

## [0.1.31] - 2026-10-20

### 修复
- **聊天图片裂图与灯箱「下载原图」失效**：图片为省内存改用 blob: URL 后，CSP 只放行显示未放行读取——聊天图片全部裂图、下载保存框都不弹。现在显示与下载两条链路都放行（只限渲染进程自建的内存 blob，不开放网络出口），附件图片和灯箱下载恢复正常（#144，自 0.1.28 起）。
- **子代理详情把「已工作」算成 49 万小时**：没有落盘时间戳的子会话消息把内部缓存版本号误当成 Unix 时间。计时只用消息真实时间，没有时间就不显示，不再编造（#147）。
- **子代理运行中有轮次却看不到执行过程**：单子代理把实时转录路径发布在 step 里而 Desktop 只读顶层，导致运行中详情显示「转录不可用」。现在运行中即可看到执行过程，读取失败保留已显示记录（#145）。
- **项目行跟着会话转菊花**：0.1.30 把运行状态聚合到了项目行，但运行状态是会话级属性。已回退：项目行只保留文件夹图标，菊花只出现在运行中的会话行（#142，用户反馈）。
- **启动台出现两个「PI Desktop」**：打发布包时 `dist/mac-arm64/` 残留一份同名应用被系统各注册一份。打包后现在会兜底清理（#143）。

### 性能
- **大会话刷新负担降低**：历史响应不再反复携带界面未显示的工具图片 base64（500 行/29 个 1MiB 图片块的实测 IPC 从 48–57ms 降到约 1ms）；用户附件与内部完整历史不变（#146）。

### 文档
- CC vs pi 质量组件差距调研：四路一手材料 + P0/P1/P2 实施清单（#139）。

## [0.1.30] - 2026-10-19

### 修复
- **后台子代理工作时侧栏误显空闲**：主任务暂停等待子代理（异步 launch 工具已返回、父代理无新输出）时，会话行继续显示运行标识；项目折叠后项目行也保留运行提示，不再误以为任务结束。子代理完成后自动收口。此前只依赖工具事件快照，现持续读取子代理运行状态（有界异步扫描，不回扫对话历史）。
- **子代理轮询导致的主进程 CPU 尖峰与打字卡**：主进程对每个 pinned 子代理都重扫一遍整条会话分支，117MB / 3.2 万条会话上 200 个 pinned 实测 287ms/拍（轮询 2–10 秒一次）。改为一次扫描 + 查表，实测 287ms→4ms。
- **关闭所有窗口后重开，子代理进度提示永久失效**：关闭窗口的资源回收会误停子代理状态扫描，重连后不再恢复；改为按生命周期代际启停，旧扫描结果不会污染重连会话。

## [0.1.29] - 2026-10-18

### 修复
- **打字卡顿六层根治（大会话）**：从埋点数据逐层定位——会话分支计算 543ms→0.4ms、流式期间历史解析 550ms→4ms、打字草稿不再触发全界面重绘（实测打字延迟 p50 从 241ms 降到 29ms）、主进程增量检查不再全量扫描（流式期间 CPU 从 100% 回落到个位数）、历史消息传输从 202MB 压到 1.5MB、任务清单改为增量统计消除流式期间的重复编译风暴。
- **主进程 CPU 再次吃满（流式期间 99.8%）**：文件监听对目录事件的三个全量回退漏洞——现在目录级变化只做轻量发现，全量扫描只剩 36 秒一次的兜底。
- **钉钉机器人「配好了但完全没反应」**：启动竞态把通道状态钉死——首次启动失败后被静默吞掉，之后永远不再尝试，且日志零条无从排查。现在失败会自动重试、全程日志落盘到 `~/Library/Logs/PI Desktop/im-bot.log`，连接/断开/消息处理/回复失败全程可查。
- **任务清单「进程」区块空白**：长任务的清单调用掉出渲染窗口后即使模型写了也看不见——现在主进程从全量历史取最后一次清单随界面下发，跨窗口持久；同时引导语强化为命令式规范（开工前必建清单、完成立即标记），模型建清单的意愿明显提升。
- **设置页出现两个「子代理」**：内置版与第三方插件共存时的显示错误——实际只有一个在跑，徽标列表此前不经过共存检测。
- **内置 subagent 彻底下线**：避免与用户自装的 subagent 扩展（如 pi-subagents）双轨混淆，子代理能力完全由你安装的扩展提供；设置页改为状态展示，未安装时给安装指引。
- **侧栏状态面板 token 数格式化**：十亿级上下文用量显示为 B 档，与其他面板对齐。

### 新增
- **大会话内全文搜索**：主进程索引层支撑，顶栏搜索新增「会话内」结果区，点击命中直接跳转到对应消息（205MB 会话实测 28ms 查完）。
- **会话地图**：侧栏新入口，长会话按轮次导航、高亮当前轮、按状态筛选徽标。
- **会话大纲持久化**：点开大会话直接显示大纲，不再重建（实测冷启动 8ms→热 0.4ms）。
- **性能埋点**：控制台 `__piPerf.report()` 输出输入延迟/长任务/阶段耗时报告，卡顿先度量再治理。

## [0.1.28] - 2026-10-18

### 修复
- **侧栏幽灵「正在运行」**：5 个会话显示「运行中」但实际 0 个——子代理计数只在事件到达时刷新，最后一个子代理跑完后没有新事件，数字永不清零；进程死掉的快照也永远留在 running。现在会话结束/空闲/停止时一并重算归零，陈旧的死快照会被标记为已中断（#137）。
- **工作流卡片假活**：238 个子代理调用的长会话里，16 个早已结束的工作流卡片永远显示「等待工作流报告子任务 · 运行中」——主进程只校正最后 32 个调用的终态，更早的卡片拿不到真实状态。正在看的卡片现在都会穿透读取真实终态（#138）。
- **插件「编辑源码」点不开**：窗口一闪就消失——前端与主进程的资源编号不一致导致读取失败，而失败时直接关了窗。修好编号，失败时保留窗口显示原因和重试（#134）。
- **打字卡顿（大会话）**：0.1.26/0.1.27 修的是数据层，这次修的是渲染层——打开 27219 条消息的会话，折叠起来的工具/思考段此前仍会被完整构建（每拍几十万个节点）。现在折叠层不构建内容、流式文本按块更新，实测 HTML 体积 -39%、输入延迟体感明显下降（#138）。
- **大会话打开时主进程吃满一个核**：205MB 的会话每次刷新都全量序列化传输。现在只传尾部一屏 + 按需补拉，实测主进程 CPU 从 99% 降到 14%、传输量 -73%（#138）。
- **大会话图片内存**：117 张图共 195MB 的会话，图片每次渲染都重新拼一份 base64 字符串（GB 级垃圾）。改为浏览器位图 + 引用计数管理，内存与 GC 压力显著下降（#137）。

### 新增
- **任务清单所有模式都能建**：此前只有计划模式注入了清单工具，其他模式下模型想建也建不了。现在任何访问模式都能创建/更新任务清单，侧栏「进程」区块实时显示进度（#138）。
- **大会话历史分页**：打开大会话只载入尾部一屏，顶部「更早的消息」按需补拉（传输层与渲染层两层分页）（#138）。

## [0.1.27] - 2026-10-17

### 修复
- **打字卡顿根治（大会话）**：0.1.26 修的是主进程，这次修渲染侧——实测万条消息的会话每 150ms 的重算从 259ms 降到 10ms（22 倍），打字不再被卡死。同时侧栏会话行的「运行中」标识现在会覆盖子代理：主任务结束了但子代理还在跑，菊花继续转，不会再误以为任务已完成（#133、#135）。
- **大会话里子代理进度/详情丢失**：子代理调用超过 32 个时，老的工作流卡片会 silently 丢失、点开没有进度也没有转录。现在你正在看的卡片一定能读出数据（#132）。
- **插件「编辑源码」点不开**：窗口一闪就消失——真实原因是前端与主进程的资源编号不一致导致读取失败，而失败时直接关了窗（连错误都没看到）。修好编号 + 失败时保留窗口显示原因和重试（#134）。
- **钉钉机器人「配好了但没用」**：任务通知其实一条都发不出去——需要单独填群机器人的 Webhook，而旧界面把「通知」和「双向对话」两个通道平铺在一起、填了其中一个没有任何提示。配置页重做为分组卡片式，缺 Webhook 时明确警告（#136）。

### 新增
- **副驾可以看懂主会话在做什么**：副驾面板现在会收到主对话的摘要背景（最近几轮在聊什么、当前任务进度），问「刚才说到哪」不用再手动贴上下文；界面与主对话完全对齐（同样的消息渲染、工具卡片、审批卡、输入框）（#131）。
- **渠道配置页重做**：按「任务通知 / 双向对话 / 通知场景」分组的卡片式布局，每项写清用途；缺必填项时醒目警告（#136）。
- **四个自研插件内置为默认包**：子代理、项目记忆、质量提示词、质量闸门——新环境首次启动自动安装，CLI 同样生效；如果你已装了同名（不同来源）插件，Desktop 不擅自替换，会弹通知说明（#136）。

## [0.1.26] - 2026-10-17

### 修复
- **打字卡顿修复（大会话）**：主进程解析会话历史的方式改为「只读新增的尾部」——103.7MB 的会话从每次全量重解析 421ms 降到平均 0.18ms，历史读取也不再每次全扫（热扫 173ms / 冷扫 3.5s → 快路径 0ms）。长会话里打字、看输出的卡顿主要就是这个（#128）。
- **手机远控发送不再延迟**：手机上点发送先立刻上屏，不再等桌面端确认；失败会撤回那条消息并提示（#130）。
- **手机远控不再一直弹确认框**：审批卡过期后点「取消」只报错不消失、导致每点一次再弹一次的死循环已修；现在会向桌面端核对后再决定撤卡，断线期间漏掉的审批卡也会在重连时自动清理（#130）。
- **手机远控页面缩放**：锁定误触发的双指缩放；输入框聚焦时不再被 iOS 自动放大页面（#130）。
- **手机远控可以编辑重发消息**：已发送的消息旁新增「编辑」按钮，与桌面端同一套回退重发能力（会截断该消息之后的对话）；运行中或等待审批时会被拒绝并说明原因（#130）。

### 改进
- **子代理卡片显示任务主题**：工作流子代理的名称从抽象 key（如 `cc-latest`）改为实际在做什么（如「调研 Claude Code 最新版本的质量机制增量」）；任务内容被脱敏时只显示原有标识，绝不从脱敏文本反推（#129）。
- **子代理标识改为主对话内的 bot 图标卡片**：撤掉顶部常驻横幅，子代理状态就显示在对话流里自己的工具卡片上，切换会话不再被打断（对齐 ZCode 形态；#127）。

## [0.1.25] - 2026-10-16

### 修复
- **切换会话不再弹确认**：子代理工作中时输入框上方仍常驻提示、随时可看；但切换到别的会话不再被打断（切换本来就不停止后台子代理，切回即可继续查看）。「断开会话」因为是终止进程的不可逆操作，确认照旧保留（#126）。
- **内置 pi 内核升级到 1.3.0**：随新内核修复「继续会话后子代理等工具失效」的上游问题；本机装了 pi 1.3.x 的用户可直接选用「本机 pi」，不再回退内置（#125）。
- **升级守卫**：修复本机装有全局 pi 时，内置运行时可能被环境变量重定向、导致「声明 1.3.0 实际跑 1.2.0」与打包校验失败的错配（#125）。

### 其他
- 新增两条离线 RPC 冒烟（`pnpm smoke:rpc` / `pnpm smoke:rpc-full`）与内置运行时完整性测试，作为每次 pi 内核升级的固定回归（#125）。

## [0.1.24] - 2026-10-16

### 新功能
- **子代理工作中，主对话看得见**：后台子代理运行时，输入框上方常驻一条「N 个子代理正在工作」提示，点击直接打开子代理面板；切换会话或断开会话时若有子代理还在跑，会先向你确认——不再一不留神就弄丢它们。断开是不可逆操作，即使不是当前会话也会先确认（#124）。

### 修复
- **模型配置保存后运行中会话即时生效**：保存模型/提供商/凭据后，已连接会话在同一进程内重读 models.json、重绑当前模型并回读思考等级（如扩展 max）；任务正在跑/排队/重试时延后到安全空闲再刷新，不打断请求。失败或超时明确报错，不显示假成功，也不返回模型凭证。手动「刷新模型列表」也走真刷新而非仅读快照（#122）。
- **子代理详情能读到任务内容**：新版异步子代理的会话转录此前显示「不可用」——子运行没上报会话文件路径；现在从父任务记录里取回，严格校验路径与身份后才读取（#122、#121）。
- **异步 completions 子代理卡片恢复**：以 completions 形态返回的子代理重新出现在卡片并可查看转录（#121）。
- **任务计划不再张冠李戴**：长期会话会在计划面板显示很久以前别的任务的清单；现在只显示最近一轮的计划，新一轮还没建清单时就是空的（#123）。
- **长会话渲染更顺**：界面文案改为进程内缓存，修复每次渲染新建对象击穿 React memo、导致流式输出期间全树重渲染的性能回归（#120）。

## [0.1.23] - 2026-10-15

### 新功能
- **/skill 调用只显示你的指令**：调用技能时消息默认只展示你输入的那句话，技能全文折叠成一行按需展开；编辑重发仍保留技能上下文（#119）。
- **任务清单合成计划文档**：没有独立计划文档时，把任务清单合成一整页 Markdown 计划（含进度与状态表），可一键复制（#116）。
- **提示缓存第二断点**：长会话在「上一请求写入点」补一个显式缓存断点，提升提示缓存命中、降低重复输入成本；仅对 Anthropic 系载荷生效，可关（#118）。

### 修复
- **异步子代理卡片可见**：新版异步 single 工作流的子代理重新出现在卡片，并可按需查看子会话转录尾部（严格路径/身份校验）（#115）。
- **斜杠/技能候选键盘导航**：↑↓ 在候选列表循环移动、Enter 选中恢复；@文件 选中不再丢 `@` 前缀（#117）。

## [0.1.22] - 2026-10-15

### 修复
- **子代理卡片恢复显示**：新版异步工作流派发的子代理重新出现在右侧「子代理」卡片，运行、完成、失败状态持续刷新；主对话空闲不再被误标为「已中断」，单个子代理可独立移除且不会误伤同批其他子代理。内部状态的读取做了严格的路径与身份校验，不会暴露子代理的提示词或对话内容（#113）。
- **工作区记忆页对齐集中存储**：存储目录显示真实所在位置（集中项目记忆显示 `~/.pi/agent/memory-projects/<项目键>/`），不再是过时的项目内 `.pi/memory` 路径；开关与链路说明改为准确描述（插件自管注入、满足条件时后台整理），迁移确认文案按存储类型适配（#114）。

## [0.1.21] - 2026-10-15

### 修复与体验改进
- **双层记忆插件兼容**：正确识别 `@wengine-ai/pi-scoped-memory`，全局/项目记忆注入由插件管理，不再用旧环境变量覆盖。Desktop 自动摘要、记忆浏览与文件移动使用集中项目目录 `~/.pi/agent/memory-projects/<项目键>/`，不再创建项目内 `.pi/memory`（#110）。
- **技能全文与 Goal 协议折叠**：内核注入的长文本默认折叠为一行，按需展开查看完整内容；仅改变界面展示，发送给模型的上下文不变（#111）。
- **子代理不再显示成独立会话**：识别新版异步子代理的嵌套会话，即使文件头缺少父标记，桌面侧栏与手机端也不会混入这些内部会话；父会话文件变化时同步刷新缓存，兼容重叠扫描目录（#112）。
- README 同步 pi 兼容窗口 `[0.85.1, 1.3.0)` 与内置运行时 1.2.0 的说明（#109）。

## [0.1.20] - 2026-10-14

### 新功能
- **手机端历史懒加载**：远程页进会话只拉最近 50 条，更早历史随上滑「加载更早」按需翻页。大会话（百 MB 级）不再每次全量重拉，进会话、切会话、回合结束都秒开。
- **技能列表键盘操作**：「+」菜单的技能/文档/项目上下文列表支持 ↑↓ 移动光标、Enter 选中，键盘全程可达；带搜索框过滤时高亮自动回到第一项。

### 修复
- **自动化任务不再重复执行**：此前任务在原会话与新建的「自动化：…」会话里会各跑一次。根因是任务排进用户正忙的会话后，被用户自己回合的结算事件误判为「已完成」，下一次触发便另开新会话再跑；现在忙碌会话按 pi 既定语义排队等待，结算只在见到本步骤真正开始后认账，排队中的步骤被你撤回/改写时立即失败提示，不再静默挂死。
- 手机端思考流不再全文铺满屏幕：流式中折叠为「思考中…（N 字）」一行可展开，正文开始后自动收起，历史消息折叠为「已思考（N 字）」；同时治理了渲染抖动（节流 + 智能滚底，上滑看历史时不再被拉回底部）。
- 模型编辑器「会话亲和」选项卡片改为上下堆叠，不再被说明文字撑成超宽卡片。

## [0.1.19] - 2026-10-13

### 新功能
- **内置 pi 运行时升级 1.1.0 → 1.2.0**：捆绑 runtime 与本地 CLI 兼容窗口同步放宽。升级前已核对协议面：RPC 命令集 33 个与 1.1.0 逐一相同、事件面（extension_error / extension_ui_request / response / user_bash）无增减、Desktop 依赖的 13 个命令签名不变；升级后捆绑 1.2.0 六命令 RPC 冒烟实测全通。
- **手机端支持发送截图**：远程页新增图片附件（相册/拍摄，png/jpeg/webp/gif，最多 10 张、编码后总量 10 MiB），随消息发给模型；连接行显示桌面端版本号，切回前台自动刷新。

### 修复
- 手机端可见性与桌面侧栏完全同口径：已移除/归档项目、子代理与副驾内部会话不再出现在列表、历史与实时事件里（含符号链接别名路径、项目移除即时广播）；历史接口对不可见会话返回 404。

## [0.1.18] - 2026-10-13

### 修复
- 侧栏底部版本号显示「Desktop X · pi Y」两段：#89 只落了数据层与样式，桌面应用版本从未真正显示出来；本修复补上 renderer 展示与 main 进程的 app.getVersion() 接线，并附防回归测试。
- 手机远控不再展示已归档/已删除的项目：远程页项目视图此前未按桌面侧栏同口径过滤归档会话与已移除项目，归档删除的项目仍会出现在手机端列表。

## [0.1.17] - 2026-10-13

### 新功能
- 会话统计新增「输出速度 / 缓存命中率 / 上下文占用」一行：一眼看清模型出字快慢（t/s，含思考 token，只统计本次连接有效完成的调用，排除错误/中止、无用量、首 token 等待、工具与审批等待）、缓存复用比例（%）和当前上下文占用（%，与顶栏上下文环同源）。历史会话/刚连接时输出速度显示「—」，不做无计时依据的回推。
- 模型编辑弹窗新增「会话亲和」配置：可选择按 OpenRouter 格式（x-session-id）或 Anthropic 格式（x-session-affinity）在每次请求中携带会话 ID，供应商把同一会话路由到同一上游，提升提示缓存命中；默认不发送（OpenRouter 供应商自动开启）。
- 工作台右侧面板改「功能选择」首页：打开即居中卡片网格（变更/文件/浏览器/辅助对话），点卡片进入对应 tab，不再默认拉取 review diff；新增「辅助对话」tab，与顶栏按钮共享同一会话绑定，切换 tab 对话状态不重置（#94）。

### 修复
- 辅助对话面板首次打开不再报「会话不存在」；未发送消息的空对话也会保留绑定，重复打开或重启后继续使用同一份历史。失效绑定先重连再读取历史，历史恢复不会清除真实的发送或权限错误；功能名称统一为「辅助对话」。
- 子代理目录中，失败或已结束的子代理可单独点击 × 移除，不再因同批次其他子代理仍运行而无法清理；「清空」仅移除已结束记录，运行中的子代理与原始会话历史不受影响（#92）
- 切换会话后视口自动贴底到最新消息：根治 keep-alive 会话视图的「跟随」状态跨会话残留——此前每次切换都停在最早位置，要手动点「回到最新」（#95）。

## [0.1.16] - 2026-10-11

### 新功能
- **辅助对话面板**：主对话旁新增独立辅助对话面板（顶栏「辅助对话」按钮）。每个主会话配一个独立旁路 pi 会话——只读工具、独立历史，问澄清、做改写不打扰、不污染主会话上下文；关闭面板进程保留，随时唤回；面板关着时辅助对话有提问/待权限会亮角标提示（#86）
- **应用内检查更新**：启动后自动检查新版本（每 6 小时复查，Help 菜单可手动触发），有新版本时侧栏方向符号右侧亮绿色下载标（#84）
- **自动更新**：点绿点 → 下载更新包（Dock 进度）→ 确认后自动换包重启，全程不用开浏览器；下载经 sha256 完整性校验，换包失败自动回滚旧版本（#85）

### 修复
- 辅助对话/主会话彻底隔离：辅助对话不出现在侧栏、通知、IM 机器人与手机端；满员时打开辅助对话绝不挤掉主会话连接（#86）

## [0.1.15] - 2026-10-10

### 新功能
- **内置 pi 运行时升级 1.0.4 → 1.1.0**（#81）：新增 `agent_settled.aborted` 事件字段（区分用户中止与自然完成）；协议面（14 RPC 方法 + 13 类事件）完全兼容
- **提问/审批卡键盘直达**（#82）：↓ 从选项移到「自定义回答」输入行可直接键入，↑/Tab 移回选项，Enter 恰好提交一次；审批卡支持 Shift+Enter 换行
- **第三方 ask_user_question 插件共存**（#83）：检测到 rpiv 等第三方提问插件时 Desktop 不再加载内置版（此前同名冲突导致 pi 进程启动即退出、会话打不开、思考等级选不到）；第三方插件的提问自动渲染成富问题卡片，回答按原生协议逐题回传；不可桥接的超大问卷自动退回原生对话框

## [0.1.14] - 2026-10-09

### 新功能
- **自动化任务默认复用项目会话执行**：任务触发时在项目最近空闲的会话里跑，上下文连续、结论出现在原对话；可在任务表单显式选「独立新会话」（#79）。复用的会话绝不关闭，模型/思考等级沿用会话现状
- **运行中过程整轮折叠**：点击任一「执行过程」组头把整轮工具/思考收成一条汇总，点开恢复逐段视图（#80）
- **会话连接上限 6 → 12**：满员自动断开最久空闲会话腾位（历史无损，点开即重连），不再直接拒绝（#75）

### 修复
- **超大会话不再从侧栏消失**：96MB 会话跨过旧 64MiB 读取上限导致整个会话从列表蒸发；上限提至 512MiB，超限降级为「元数据可见」（#78）
- **钉钉一键配置 No handler**：IPC 通道名错配（#49 起即坏），一键配置现已可用；`/compact` 摘要截断的英文裸错误改为可执行中文文案（#77）
- **未发送草稿按会话保留**：文字+图片/文件/技能附件切换会话不丢；↑↓ 历史召回原样还原全部附件（#76）
- **运行中轮次结果位置跳变**：过程叙述流式期间按时间线原位可见，不再因「结论位」翻转而反复跳进跳出折叠块（#80）
- 停止/重试期间组头恢复「用时」计时（分割线上面是计时、下面是过程内容）（#74）

## [0.1.13] - 2026-10-07

### 新功能
- **`desktop_schedule` 定时任务工具**：agent 可创建/管理 Desktop 定时任务（一次性/周期/cron），由 Desktop 调度器在独立会话执行
- **钉钉扫码一键配置**：应用注册 device flow 自动建应用并回填凭据，扫码直达开发者后台创建页 + 分步指引（#48/#49）
- **微信渠道上线**：扫码绑定 + 任务通知推送（Server酱/PushPlus）（#50）
- **手机远程页改版**：ZCode 式项目列表 + 二级对话视图（#47）
- **模型编辑器推理等级**改为 ZCode 式可编辑 chips（加/减/自定义映射值）（#54）

### 修复
- 渲染层黑屏防护：导航跑飞自动拉回 + 渲染异常留痕（#51）
- 用户消息气泡文字溢出：断行策略升级 + 气泡兜底裁剪（#52）
- 侧栏折叠后左上切换图标点击无效：展开入口收敛到 TopBar no-drag 区（#55）
- 压缩记录 token 口径修正 + 补压缩后 tokens（#46）

## [0.1.12] - 2026-10-02

### 新功能
- **pi 0.99–1.0 适配**：内置运行时升级 pi 1.0.0 / Node 22.23.3；直连生图（图像模型目录 + 会话内生图卡片）（#15）
- **插件市场统一管理**：扩展管理并入插件市场，设置页去重、插件页补齐启停/更新/源码编辑能力（#12/#14）
- **MCP 管理**：服务器停用开关与导入增强、连接状态点（#3）
- 记忆 UI：控制面板计数徽标与工作区/预览入口（#2）
- 渠道品牌图标对齐 ZCode + ask_user_question 键盘高亮可见性（#10）
- 通知列表长列表治理：相同通知合并计数 + 列表独立滚动
- 选中态高亮可见：单击勾选从 6% 灰底改为主色描边（#11）

## [0.1.11] - 2026-09-30

### 新功能
- **运行时核心**：重试组、模型重试态、假 running 自愈、记忆桥与语音服务（#1）
- 设置/模型页：技能范围切换与 MCP 连接状态点（#5）
- 聊天与工作台交互：ZCode 对齐的一批体验（#4）

## [0.1.1] - 2026-09-26

### 新功能
- **审批/ask 对齐 ZCode**：权限卡（文件名/目录/增删行数/命令摘要 + 可展开 diff + 五选项 + 键盘操作）；ask 卡一次一题+翻页器、单选/多选/自定义回答；计划审批自动展开 PlanViewer
- **语音输入**：输入框麦克风按钮 + 独立 ASR 模型列表（转写追加草稿不自动发送）
- 右侧边栏内置浏览器（webview 安全边界）、终端底部停靠、`/compact` 命令四层打通、↑/↓ 发送历史 recall（按工作区隔离）

### 稳定性
- 切屏/切会话回来历史首次加载失败自动重试（退避 1s→8s）；focus/可见性恢复时对账 pi 侧 run 快照，卡死的「已工作」计时自动拉直；乐观气泡升级（带图片、已发送观感）

## [0.1.0] - 2026-09-24

### 新功能
- **局域网远控升级为可控制**：POST prompt/stop/respond 写路由 + 审批卡片/实时打字机/停止按钮
- 已发送消息支持复制与编辑重发（对齐 ZCode chat.message.copy/edit）；已发送图片点击放大预览与下载
- **记忆管理桥接**：desktop-memory 扩展每轮对话后自动整理 + 设置页记忆文件列表/一键装 pi-memory
- 代码查看器语法高亮与 diff 行颜色对齐 ZCode

### 修复
- 返回应用慢：ChatView 保活回归，大会话重挂秒级长帧消除
- 子代理「清空」重启后又出现（preferences 读回丢字段）

## [0.0.1] - 2026-09-24

- 项目初始脚手架（Apache-2.0）
