/**
 * Synapse 员工工作台客户端（C/S 瘦客户端核心，UI/主进程无关，可独立测试）。
 *
 * 设计对应 Synapse resources/cs-workbench-architecture.md：
 * - 服务端地址来自配置，不写死；换网后地址不变即可凭同一游标补齐消息；
 * - 通知以拉取为主（轮询），服务端→客户端不依赖入站连接；
 * - 游标持久化由调用方提供 storage，重复轮询不重复消费；
 * - 网络不可达进入离线状态，恢复后自动重新注册并继续拉取；
 * - 本地不保存服务端唯一数据，storage 仅保存设备标识与游标等可重建状态。
 */

export interface WorkbenchNotification {
  seq: number;
  kind: string;
  title: string;
  body?: string;
  project_id?: string | null;
  node_id?: string | null;
  ref_id?: string | null;
  created_at?: string;
}

export interface WorkbenchStorage {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
}

export interface WorkbenchConfig {
  baseUrl: string;
  token: string;
  deviceId: string;
  deviceName: string;
  /** 轮询间隔毫秒，默认 5000 */
  pollIntervalMs?: number;
}

export type ConnectionState = 'offline' | 'registering' | 'online';

export interface WorkbenchHandlers {
  onNotifications?: (notifications: WorkbenchNotification[]) => void;
  onStateChange?: (state: ConnectionState) => void;
  onError?: (error: unknown) => void;
}

interface FetchLike {
  (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{
    status: number;
    json(): Promise<unknown>;
  }>;
}

export class WorkbenchClient {
  private state: ConnectionState = 'offline';
  private cursor = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inflight = false;
  private fetchImpl: FetchLike;
  private timers: { setInterval: typeof setInterval; clearInterval: typeof clearInterval };

  constructor(
    private config: WorkbenchConfig,
    private storage: WorkbenchStorage,
    private handlers: WorkbenchHandlers = {},
    deps: { fetch?: FetchLike; timers?: { setInterval: typeof setInterval; clearInterval: typeof clearInterval } } = {},
  ) {
    if (!/^https?:\/\/.+/.test(config.baseUrl)) throw new Error('服务端地址必须是 http(s) URL，不能写死或留空');
    // 规范化尾斜杠，避免与内部 /api/workbench 前缀拼成双斜杠导致永久离线
    config.baseUrl = config.baseUrl.replace(/\/+$/, '');
    // SAFETY: 全局 fetch 满足 FetchLike 的子集（返回带 status/json 的 Response），测试可注入替身
    this.fetchImpl = deps.fetch ?? (fetch as unknown as FetchLike);
    this.timers = deps.timers ?? { setInterval, clearInterval };
    const saved = storage.get(this.cursorKey());
    this.cursor = saved ? Number(saved) || 0 : 0;
  }

  private cursorKey() { return `workbench:${this.config.deviceId}:cursor`; }
  private headers() { return { 'Content-Type': 'application/json', Authorization: `Bearer ${this.config.token}` }; }
  getState(): ConnectionState { return this.state; }
  getCursor(): number { return this.cursor; }

  private setState(next: ConnectionState) {
    if (this.state === next) return;
    this.state = next;
    this.handlers.onStateChange?.(next);
  }

  private async post(path: string, body: unknown) {
    return this.fetchImpl(`${this.config.baseUrl}${path}`, { method: 'POST', headers: this.headers(), body: JSON.stringify(body) });
  }
  private async get(path: string) {
    return this.fetchImpl(`${this.config.baseUrl}${path}`, { headers: this.headers() });
  }

  /** 注册并启动轮询；重复调用安全。换网/重启后凭持久化游标继续。 */
  async start(): Promise<void> {
    this.setState('registering');
    try {
      const res = await this.post('/api/workbench/register', { deviceId: this.config.deviceId, name: this.config.deviceName });
      if (res.status !== 200) throw new Error(`注册失败：HTTP ${res.status}`);
      const data = await res.json() as { cursor?: number };
      // 服务端游标与本地持久化游标取较大者，避免换设备/重装后回退重复通知
      this.cursor = Math.max(this.cursor, data.cursor ?? 0);
      this.storage.set(this.cursorKey(), String(this.cursor));
      this.setState('online');
      if (!this.timer) {
        this.timer = this.timers.setInterval(() => { void this.poll(); }, this.config.pollIntervalMs ?? 5000);
      }
      // 不隐式触发未等待的 poll：调用方需要首屏数据时显式 await poll()，避免 start resolve 时游标尚未推进
    } catch (e) {
      this.setState('offline');
      this.handlers.onError?.(e);
      throw e;
    }
  }

  /** 一次游标拉取；网络失败转离线但不抛断流程，下次轮询自动重试。 */
  async poll(): Promise<WorkbenchNotification[]> {
    if (this.inflight) return [];
    this.inflight = true;
    try {
      const res = await this.get(`/api/workbench/inbox?deviceId=${encodeURIComponent(this.config.deviceId)}&cursor=${this.cursor}`);
      if (res.status === 404) {
        // 设备注册信息在服务端失效（如长期离线被清理）：重新注册
        this.setState('registering');
        await this.start();
        return [];
      }
      if (res.status !== 200) throw new Error(`拉取失败：HTTP ${res.status}`);
      const data = await res.json() as { notifications?: WorkbenchNotification[]; nextCursor?: number };
      this.setState('online');
      const notifications = data.notifications ?? [];
      if (typeof data.nextCursor === 'number' && data.nextCursor > this.cursor) {
        this.cursor = data.nextCursor;
        this.storage.set(this.cursorKey(), String(this.cursor));
      }
      if (notifications.length) this.handlers.onNotifications?.(notifications);
      return notifications;
    } catch (e) {
      this.setState('offline');
      this.handlers.onError?.(e);
      return [];
    } finally {
      this.inflight = false;
    }
  }

  /** 人工审批提交，幂等由服务端保证；离线时直接失败由调用方提示。 */
  async decide(approvalId: string, decision: 'approved' | 'rejected', reason: string) {
    const res = await this.post(`/api/workbench/approvals/${encodeURIComponent(approvalId)}/decide`, { decision, reason });
    if (res.status !== 200) throw new Error(`审批提交失败：HTTP ${res.status}`);
    return res.json();
  }

  /** 优雅退出：停止轮询并尽力发送一次离线心跳；网络不通时静默，由服务端按 last_seen 过期判定离线。 */
  stop(): void {
    if (this.timer) { this.timers.clearInterval(this.timer); this.timer = undefined; }
    try {
      void this.post('/api/workbench/heartbeat', { deviceId: this.config.deviceId, online: false }).then(() => undefined, () => undefined);
    } catch {
      // 离线：忽略，服务端会依据 last_seen 过期判定
    }
    this.setState('offline');
  }
}
