# PI Desktop

**English** | [简体中文](./README.zh-CN.md)

[![Release](https://img.shields.io/github/v/release/xiaoliu10/pi-desktop?display_name=tag&sort=semver)](https://github.com/xiaoliu10/pi-desktop/releases/latest)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Electron](https://img.shields.io/badge/Electron-33-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![pi](https://img.shields.io/badge/pi-0.85.1%20to%20%3C1.3.0-4c1)](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)

**The desktop workbench for the [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) — see every step, approve every action, and stay in charge.**

PI Desktop wraps your local **pi CLI** in a real desktop app: streaming conversations with the full agent process on display (thinking, tool calls, subagents, plan progress), line-level change review, a built-in terminal, and remote control from your phone. Bring your own models — authentication stays inside pi, never in the frontend.

| Chat with full process disclosure | Remote control from your phone |
| --- | --- |
| ![Chat view](./docs/images/hero-chat.png) | ![Remote control](./docs/images/remote-control.png) |

## Why PI Desktop

- **Nothing hidden.** Thinking streams, tool calls, subagent activity, plan checklists, even context compaction — everything the agent does renders as a live timeline, with elapsed-time badges and code blocks you can copy with one click.
- **Supervised autonomy.** Every file edit and command asks before it runs (allow once / always for this session / deny), switchable per task to auto-edit or full access. The Review panel shows the net workspace diff against Git HEAD — it never claims another session's changes as its own.
- **Self-healing runs.** Lost settlement confirmations and "fake running" states — the classic ways agent UIs hang forever — are detected and recovered automatically, with in-chat error rendering instead of dead-end banners.
- **Stay in flow.** Edit a sent message while the task is running (it becomes a queued follow-up or an immediate steer), queue follow-ups, interrupt anytime, and keep several sessions alive across projects.
- **Away from desk.** Scan a QR code to drive the current workspace from your phone on the LAN — watch the live conversation, approve tool calls, stop tasks. Or connect a Bot channel (DingTalk / Feishu / Telegram / WeChat notifications) for longer sessions with group notifications.
- **A workbench, not a chat box.** Multi-tab terminal (node-pty + xterm) that survives in the background, plan mode with a live checklist viewer, `@` file references, image attachments, and optional voice input.
- **Bring your own model.** pi owns provider config and auth: OpenAI, Anthropic, subscription login, or any OpenAI-compatible endpoint (DeepSeek, Ollama, LM Studio, vLLM, gateways). Switch models mid-session; separate ASR models for voice.
- **Bilingual UI.** Chinese and English, switchable in settings.

## Quick start

> Requirements: [pi CLI](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) installed and verified in a terminal (auth and models are managed by pi itself), Node.js ≥ 20 if building from source.

**Download** the installer for your platform from [Releases](https://github.com/xiaoliu10/pi-desktop/releases/latest):

- macOS (Apple Silicon): `PI.Desktop-<version>-arm64.dmg`
- Windows: `PI.Desktop.Setup.<version>.exe`

Or run from source:

```bash
pnpm install
pnpm dev        # Vite HMR + Electron
# or
pnpm build && pnpm start
```

> If the Electron binary wasn't downloaded during `pnpm install` (pnpm 10+ blocks build scripts by default), run `pnpm rebuild electron`.

### First run

1. Start PI Desktop — your existing CLI sessions appear on the left automatically, grouped by project.
2. Browse any session read-only, then click **Continue in Desktop** to create a continuation copy; the CLI original stays untouched.
3. Start a new session, pick the project trust and tool permission mode, choose a model, and send your first task.

Verified against pi **0.85.1 up to (not including) 1.3.0 on macOS and Windows** — the bundled runtime ships 1.2.0. Unknown versions stay readable but are disabled for execution; the app falls back to the bundled runtime.

## How it works

```
┌─────────────── PI Desktop (Electron) ───────────────┐
│  Renderer   React UI: chat · review · terminal ·    │
│             plans · plugins · settings · remote     │
├────────────── contextBridge (typed IPC) ────────────┤
│  Main        session discovery · self-healing RPC   │
│              watchdog · permissions · safeStorage   │
└──────────────────────┬──────────────────────────────┘
                       │ pi --mode rpc
┌──────────────────────▼──────────────────────────────┐
│  pi CLI: agent loop · tools · providers · auth      │
│  (sessions, models and skills stay in pi)           │
└─────────────────────────────────────────────────────┘
```

PI Desktop drives your local pi through its RPC mode. CLI sessions are discovered on disk and followed live; nothing is imported or duplicated. Desktop settings store only paths and UI preferences — API keys and subscriptions never leave pi.

## Feature tour

- **CLI sessions appear automatically** — grouped by cwd, following on-disk history; continuation copies keep the original read-only.
- **Per-action tool confirmation** — a dedicated pi extension implements allow / deny / cancel dialogs with session-wide grants; permission modes switchable in the composer (this is app-level confirmation, not an OS sandbox).
- **Real review** — the Review panel aggregates the net diff of file changes within a session (line-level), so you see exactly what changed.
- **Integrated terminal** — a multi-tab terminal panel toggled from the top bar; sessions stay alive in the background.
- **Plan mode** — the plan document and checklist progress render live while the agent works, with snapshot recall and one-click "execute plan".
- **Subagents** — define subagents locally; they run as standalone pi sessions with live activity cards in the conversation.
- **MCP** — stdio and Streamable HTTP servers register tools into pi, managed from the settings UI.
- **Plugins & skills marketplace** — discover, install and manage pi resources (commands, skills, extensions) from a unified page.
- **Memory** — optional long-term/project memory via the pi-memory extension, browsable and editable in settings.
- **Notifications with dedup** — queue, steering and settlement events surface once, never spam.
- **Voice input** — cloud ASR (OpenAI transcriptions endpoint or chat-multimodal gateways, with 404 auto-fallback), transcription appended to the composer, never auto-sent. See [Voice input setup](./docs/voice-input.md) for configuration details.
- **Bilingual UI & theming** — Chinese/English switchable, light/dark themes, font choice.

## 📅 Recent releases

<table>
<thead><tr><th>Version</th><th>Highlights</th></tr></thead>
<tbody>
<tr><td><strong>0.1.79</strong></td><td>Pasting an image into the composer no longer sometimes does nothing. When the clipboard carries an image (or a file URL) together with plain text, the image is now attached instead of being dropped as a plain-text paste; pasting several images in a row keeps all of them instead of losing the later ones; and if no image can be read, the text you pasted is put back into the input with a visible reason instead of the input staying empty.</td></tr>
<tr><td><strong>0.1.78</strong></td><td>The task progress panel no longer revives a previous task's checklist: only a plan written after your latest message is shown, so a delivered task no longer leaves a stale "1/8" on screen, and a new request without its own checklist shows the empty state.</td></tr>
<tr><td><strong>0.1.77</strong></td><td>Orchestrator sessions keep their pair and planner model after a Desktop restart; an orphaned subagent workflow script is no longer mistaken for a delivered answer, and scheduled runs no longer start ahead of the correction; declaring “question answered” now ends the turn instead of firing one more model request (a nested tool call can no longer close the outer batch or skip plan approval); and the right-click link menu is readable again in both themes (1.21:1 → 16.8:1 light / 16.1:1 dark).</td></tr>
<tr><td><strong>0.1.76</strong></td><td>Bundled pi is upgraded to <strong>1.11.0</strong> (local pi 1.11.x also supported). Upstream highlights: Claude Opus 5.6 / Sonnet 5.6 and Gemini Helium models, plain-path <code>@</code> completion and file-tool fixes for leading <code>@</code> and Unicode spaces in paths, much lower CPU during long-transcript streaming with a visible compaction notice, and model-list / Windows shell-lookup fixes.</td></tr>
<tr><td><strong>0.1.75</strong></td><td>Orchestrator slash-command blocks are now visible and stay visible: sending an extension command like <code>/goal-resume</code> while a task is running shows a dismissible hint above the composer (plus a system notification) and returns the text to the input, instead of looking like the app ignored you. The phantom-idle self-heal also finishes the job: a recovered stalled run now advances the orchestrator task instead of leaving it stuck "active", so commands are no longer blocked for 15+ minutes until you manually stop the task.</td></tr>
<tr><td><strong>0.1.74</strong></td><td>Orchestrator sessions now end with an actual answer: after the reviewer approves, the planner writes one final conclusion addressed to you, so the last message you read answers your question instead of being a "verified, item by item" review table. Pure questions are closed correctly too — once the planner has answered and declares so, nothing is dispatched to the executor even if it jotted down a checklist for its own notes.</td></tr>
<tr><td><strong>0.1.73</strong></td><td>Stopping a running task now cancels only the current turn and keeps the follow-up queue intact (including image attachments) in the queue panel, waiting for your instruction instead of auto-sending. Previously Stop cleared the whole queue and pushed the plain text back into the composer, so queued text you spent ages writing got mixed in and screenshot attachments were lost. Send each queued item with "Send now" (images re-attached), recall one into the composer (text + images), remove it, or keep typing a new prompt.</td></tr>
<tr><td><strong>0.1.72</strong></td><td>While a task is running, the model's newest text now appears below the tool list instead of above it: explanations are no longer pushed out of view when the model keeps running tools after speaking (one real case had 26 steps). Earlier narration and audit lines keep their chronological positions, and scrolling up to read history is never pulled back down.</td></tr>
<tr><td><strong>0.1.71</strong></td><td>The misleading "Idle task" home shortcut is removed (it only prefilled a prompt without queuing anything; use Automations for scheduled runs). A design research note comparing Orca orchestration/memory and Antigravity quota handling with PI Desktop is added (documentation only).</td></tr>
<tr><td><strong>0.1.69</strong></td><td>Orchestrator sessions can use extension slash commands such as <code>/goal</code> again: while the session is idle the command runs its own turn flow (goal drafting, checkpoints) and the orchestrator stays out of the way; while a task is unfinished these commands are still refused so they cannot interrupt the executor. Fixed file links breaking mid-sentence in long answers: adjacent text blocks of one reply are merged before rendering, so links and other inline Markdown render intact while separate replies stay separate.</td></tr>
</tbody>
</table>

> Only recent releases are listed here. See [CHANGELOG.md](./CHANGELOG.md) for the full history.

## Development

```bash
pnpm install
pnpm dev            # dev orchestration (Vite + tsc + Electron)
pnpm typecheck      # main + renderer
pnpm test           # vitest unit + browser tests
pnpm preview:ui     # pure-web UI preview (no Electron / model keys / user files)
```

Real process-isolation test run (no external model calls):

```bash
PI_TEST_EXECUTABLE=/opt/homebrew/bin/pi pnpm exec vitest run tests
```

Development docs under [`docs/`](./docs) are written in Chinese: [RPC protocol baseline](./docs/pi-protocol-baseline.md) · [Tool permission boundary](./docs/pi-permission-boundary.md) · [Settings implementation](./docs/settings-implementation.md) · [Phase 2 delivery & verification](./docs/pi-integration-verification.md).

## Differences from the reference project

The UI takes inspiration from [vastsa/PI-Desktop](https://github.com/vastsa/PI-Desktop) (LGPL-3.0, no code reused). That project pairs Electron with a Rust host core; PI Desktop is an independent, Node-only implementation focused on the pi CLI integration: a Node main process carries the host-core responsibilities, so there is no Rust toolchain to build.

## Contributing

Issues and PRs are welcome. Please open an issue to discuss the approach first; make sure `pnpm typecheck && pnpm test` passes before submitting.

## Acknowledgements

- [pi coding agent](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) — the agent kernel this workbench drives
- Product shape and architecture ideas reference [vastsa/PI-Desktop](https://github.com/vastsa/PI-Desktop) (LGPL-3.0); no code was reused
- [Electron](https://www.electronjs.org/) · [React](https://react.dev/) · [Vite](https://vite.dev/) · [zustand](https://zustand.docs.pmnd.rs/) · [react-markdown](https://github.com/remarkjs/react-markdown) · [highlight.js](https://highlightjs.org/)

## License

Licensed under the [Apache License 2.0](./LICENSE).
