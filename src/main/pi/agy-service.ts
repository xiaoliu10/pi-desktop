import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { AGY_AGENT_NAME, decideAcpPermission, type AcpPermissionRequest } from '../../shared/agy-acp';
import type { AccessMode } from '../../shared/access-mode';

/**
 * Desktop side of the local Antigravity (agy) subagent integration.
 *
 * Owns three things: the shipped agent profile, a loopback approval bridge for
 * ACP permission requests, and CLI detection. It never starts a login flow,
 * never reads credentials and never rewrites the CLI configuration.
 */

export interface AgyDetection {
  available: boolean;
  version?: string;
  binary?: string;
}


/** Quote a path as a YAML double-quoted scalar when it needs it (spaces on Windows
 *  "Program Files" or a spaced macOS .app). Plain scalars stay unquoted. */
function yamlPath(value: string): string {
  return /[\s:#"\[\]{}]/.test(value) ? `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : value;
}

/** Profile text for the shipped external-cli agent. Exported for tests.
 *  `nodePath` is the platform-correct runtime node Desktop already uses to launch pi
 *  (node.exe on Windows). The runner is passed as a string-array arg so the profile
 *  works on Windows, where a .cjs cannot be spawned by path (no shebang/exec-bit). */
export function agyProfileContent(runnerPath: string, nodePath: string): string {
  return `---
name: ${AGY_AGENT_NAME}
description: Local Antigravity CLI over ACP, with Desktop approval and a Pi fallback
runner:
  type: external-cli
  command: ${yamlPath(nodePath)}
  args: [${yamlPath(runnerPath)}]
  promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: false
inheritGlobalContext: false
inheritSkills: false
---

Complete the task you are given. Ask for permission through the host when a tool
needs approval. Report what you changed and how you verified it.
`;
}

/**
 * Install or repair only our own profile file. A user-edited file with the same
 * name is left alone unless it still carries our marker, so Desktop never
 * overwrites someone else's agent definition.
 */
export function ensureAgyProfile(agentDir: string, runnerPath: string, nodePath: string): { written: boolean; skipped?: 'foreign' } {
  const dir = path.join(agentDir, 'agents');
  const file = path.join(dir, `${AGY_AGENT_NAME}.md`);
  const next = agyProfileContent(runnerPath, nodePath);
  try {
    const current = fs.readFileSync(file, 'utf8');
    if (current === next) return { written: false };
    if (!current.includes('Local Antigravity CLI over ACP')) return { written: false, skipped: 'foreign' };
  } catch { /* missing: install below */ }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, next, 'utf8');
  // The runner is spawned by path, so it must be executable in this location.
  try { fs.chmodSync(runnerPath, 0o755); } catch { /* packaged read-only resource */ }
  return { written: true };
}

/** Detect the stock CLI. Never passes a login flag and never reads its config. */
export function detectAgy(binary = 'agy', timeoutMs = 8000): Promise<AgyDetection> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve({ available: false });
      return;
    }
    let out = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } resolve({ available: false }); }, timeoutMs);
    child.stdout?.on('data', (c) => { out += c.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); resolve({ available: false }); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const version = out.trim().split('\n')[0]?.trim();
      resolve(code === 0 && version ? { available: true, version, binary } : { available: false });
    });
  });
}

export interface AgyApprovalRequest {
  id: string;
  title: string;
  detail: string;
  cwd: string;
}

export interface AgyBridgeOptions {
  /** Current Desktop access mode for the requesting session's mode file. */
  accessMode: (modeFile?: string) => AccessMode;
  /** Show the approval card and wait for the user's choice. */
  requestApproval: (request: AgyApprovalRequest) => Promise<'allow' | 'deny'>;
  /** Directory for the loopback socket; defaults to a private temp dir. */
  socketDir?: string;
}

interface BridgeAnswer { decision: 'allow' | 'deny' }

/**
 * Loopback unix socket the ACP runner asks for permission decisions.
 * Fail-closed: an unknown token, an unreachable UI or a malformed request
 * yields a deny, never an implicit grant.
 */
export class AgyApprovalBridge {
  readonly token = randomUUID();
  private server?: net.Server;
  private socketPath = '';
  private dir = '';

  constructor(private readonly options: AgyBridgeOptions) {}

  get path(): string { return this.socketPath; }

  async start(): Promise<string> {
    this.dir = fs.mkdtempSync(path.join(this.options.socketDir ?? os.tmpdir(), 'pi-agy-'));
    fs.chmodSync(this.dir, 0o700);
    this.socketPath = path.join(this.dir, 'bridge.sock');
    this.server = net.createServer((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const index = buffer.indexOf('\n');
        if (index < 0) return;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        void this.handle(line).then((answer) => { socket.end(`${JSON.stringify(answer)}\n`); });
      });
      socket.on('error', () => { /* runner went away */ });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.socketPath, () => resolve());
    });
    return this.socketPath;
  }

  private async handle(line: string): Promise<BridgeAnswer> {
    let request: Record<string, unknown>;
    try { request = JSON.parse(line) as Record<string, unknown>; } catch { return { decision: 'deny' }; }
    if (request.token !== this.token || request.kind !== 'permission') return { decision: 'deny' };
    const cwd = typeof request.cwd === 'string' ? request.cwd : '';
    const modeFile = typeof request.modeFile === 'string' ? request.modeFile : undefined;
    const mode = this.options.accessMode(modeFile);
    const payload = (request.request ?? {}) as AcpPermissionRequest;
    const { decision } = decideAcpPermission({ accessMode: mode, cwd, request: payload });
    if (decision === 'allow') return { decision: 'allow' };
    if (decision === 'deny') return { decision: 'deny' };
    const toolCall = payload.toolCall ?? {};
    const locations = (toolCall.locations ?? []).map(l => l.path).filter(Boolean).join(', ');
    try {
      const answer = await this.options.requestApproval({
        id: randomUUID(),
        title: String((toolCall as { title?: string }).title ?? 'Antigravity 请求权限'),
        detail: locations || String(toolCall.kind ?? 'unknown'),
        cwd,
      });
      return { decision: answer === 'allow' ? 'allow' : 'deny' };
    } catch {
      return { decision: 'deny' };
    }
  }

  stop(): void {
    try { this.server?.close(); } catch { /* already closed */ }
    this.server = undefined;
    if (this.dir) { try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch { /* gone */ } }
    this.dir = '';
    this.socketPath = '';
  }
}
