import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { encryptSecret, decryptSecret } from '../secrets';
import {
  DEFAULT_WORKBENCH_CONFIG,
  type WorkbenchConfig,
  type WorkbenchConfigPatch,
  type WorkbenchConfigView,
  type WorkbenchConnectionState,
  type WorkbenchDecision,
  type WorkbenchNotification,
  type WorkbenchStatus,
} from '../../shared/workbench';
import { WorkbenchClient, type WorkbenchStorage } from './workbench-client';

/**
 * Synapse 员工工作台服务（主进程）：连接配置持久化 + WorkbenchClient 生命周期。
 *
 * 与 TunnelService 同款语义：
 * - 令牌经 Electron safeStorage 加密落盘，current()/status() 只暴露 hasToken；
 * - app 启动不自动连（startup 仅在 enabled 时连），用户在设置里开启后才连；
 * - 本地只存「设备标识 + 游标」等可重建状态，服务端唯一数据不落盘。
 *
 * deps.fetch / deps.timers 可注入，便于无 Electron、无真实网络的契约测试。
 */
export interface WorkbenchServiceDeps {
  fetch?: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;
  timers?: { setInterval: typeof setInterval; clearInterval: typeof clearInterval };
  onStatus?: (status: WorkbenchStatus) => void;
  onNotifications?: (notifications: WorkbenchNotification[]) => void;
  log?: (msg: string) => void;
}

export class WorkbenchService {
  private config: WorkbenchConfig = { ...DEFAULT_WORKBENCH_CONFIG };
  private client: WorkbenchClient | null = null;
  private lastError = '';
  private notifications: WorkbenchNotification[] = [];
  /** 游标存储：与配置同目录的独立 JSON，仅存可重建的拉取游标。 */
  private readonly cursorFile: string;

  constructor(private readonly configPath: string, private readonly deps: WorkbenchServiceDeps = {}) {
    this.cursorFile = path.join(path.dirname(configPath), 'workbench-cursors.json');
    this.config = this.load();
    // 稳定设备标识：首次生成并持久化，重启/换网不变（服务端按它去重注册与游标）。
    if (!this.config.deviceId) {
      this.config.deviceId = `pi-desktop-${randomUUID()}`;
      this.persist();
    }
  }

  private load(): WorkbenchConfig {
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<WorkbenchConfig>;
      return {
        enabled: raw.enabled === true,
        baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
        tokenEncrypted: typeof raw.tokenEncrypted === 'string' ? raw.tokenEncrypted : undefined,
        deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
        deviceName: typeof raw.deviceName === 'string' ? raw.deviceName : '',
      };
    } catch {
      return { ...DEFAULT_WORKBENCH_CONFIG };
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), { mode: 0o600 });
  }

  /** 游标存储：仅存可重建的拉取游标。键按服务端 baseUrl 命名空间隔离（P2-2）：
   * 换服务端后新服务端从头拉，换回旧服务端仍沿用旧服务端自己的游标，不回退重复消费。
   * 核心库 cursorKey() 不变，命名空间在服务层 storage 适配。 */
  private storage(): WorkbenchStorage {
    const namespace = this.config.baseUrl.replace(/\/+$/, '');
    const scoped = (key: string) => `${namespace}\u0000${key}`;
    const read = (): Record<string, string> => {
      try { return JSON.parse(fs.readFileSync(this.cursorFile, 'utf8')) as Record<string, string>; } catch { return {}; }
    };
    return {
      get: key => read()[scoped(key)],
      set: (key, value) => {
        const map = read();
        map[scoped(key)] = value;
        fs.mkdirSync(path.dirname(this.cursorFile), { recursive: true });
        fs.writeFileSync(this.cursorFile, JSON.stringify(map, null, 2), { mode: 0o600 });
      },
    };
  }

  current(): WorkbenchConfigView {
    return {
      enabled: this.config.enabled,
      baseUrl: this.config.baseUrl,
      hasToken: !!this.config.tokenEncrypted,
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
    };
  }

  status(): WorkbenchStatus {
    return {
      enabled: this.config.enabled,
      state: this.client?.getState() ?? 'offline',
      baseUrl: this.config.baseUrl || undefined,
      error: this.lastError || undefined,
    };
  }

  /** 最近一批通知（供面板首屏；后续增量走 onNotifications 推送）。 */
  recentNotifications(): WorkbenchNotification[] {
    return this.notifications.slice(-100);
  }

  /** 保存配置；token 传明文（空/缺省 = 保留已存），落盘前加密。变更后按 enabled 重建连接。 */
  async configure(patch: WorkbenchConfigPatch): Promise<WorkbenchConfigView> {
    if (patch === null || typeof patch !== 'object') throw new Error('无效的工作台配置');
    const next: WorkbenchConfig = { ...this.config };
    if (patch.baseUrl !== undefined) {
      if (typeof patch.baseUrl !== 'string') throw new Error('服务端地址无效');
      next.baseUrl = patch.baseUrl.trim();
    }
    if (patch.deviceName !== undefined) {
      if (typeof patch.deviceName !== 'string' || patch.deviceName.length > 100) throw new Error('设备名称无效');
      next.deviceName = patch.deviceName.trim();
    }
    if (patch.token !== undefined && patch.token !== '') {
      if (typeof patch.token !== 'string') throw new Error('令牌无效');
      next.tokenEncrypted = encryptSecret(patch.token);
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new Error('启用开关无效');
      next.enabled = patch.enabled;
    }
    if (next.enabled && (!next.baseUrl || !next.tokenEncrypted)) {
      throw new Error('启用前请填写服务端地址与账号令牌');
    }
    if (next.baseUrl && !/^https?:\/\/.+/.test(next.baseUrl)) {
      throw new Error('服务端地址必须是 http(s) URL');
    }
    // 配置变化先停旧连接再重建，避免旧 client 用旧地址/令牌继续轮询。
    const serverChanged = next.baseUrl.replace(/\/+$/, '') !== this.config.baseUrl.replace(/\/+$/, '');
    this.stopClient();
    if (serverChanged) this.notifications = []; // 旧服务端通知不得残留到新服务端（P2-2）
    this.config = next;
    this.persist();
    await this.sync();
    return this.current();
  }

  /** app 启动恢复：enabled=true 时自动注册并轮询；禁用/冒烟不连。 */
  async startup(): Promise<void> {
    if (!this.config.enabled) return;
    await this.sync();
  }

  private stopClient(): void {
    const client = this.client;
    this.client = null; // 先置空：代际守卫（this.client === client）立即对旧 client 失效
    if (client) {
      this.retireGeneration(client);
      client.stop();
    }
  }

  /** 代际定时器包装（P1-1）：旧 client 被 stop 后，其内部 404→start() 路径再调
   * setInterval 也直接 no-op，从根上阻止已停止的旧 client 复活轮询。 */
  private generations = new WeakMap<WorkbenchClient, { retired: boolean; handles: Set<unknown> }>();
  private retireGeneration(client: WorkbenchClient): void {
    const gen = this.generations.get(client);
    if (!gen) return;
    gen.retired = true;
    const clear = this.deps.timers?.clearInterval ?? clearInterval;
    for (const h of gen.handles) clear(h as ReturnType<typeof setInterval>); // SAFETY: handles 只收录本代际 setInterval 返回的句柄，类型即定时器句柄
    gen.handles.clear();
  }

  private async sync(): Promise<void> {
    if (!this.config.enabled || !this.config.baseUrl || !this.config.tokenEncrypted) {
      this.stopClient();
      this.emitStatus();
      return;
    }
    this.lastError = '';
    const token = decryptSecret(this.config.tokenEncrypted) ?? '';
    // 代际先于 client 存在：timers 包装绑定到 gen 对象，stopClient 时 retire 同一 gen，
    // 旧 client 内部 404→start() 再调 setInterval 也 no-op（P1-1）。
    const gen = { retired: false, handles: new Set<unknown>() };
    const baseSet = this.deps.timers?.setInterval ?? setInterval;
    const baseClear = this.deps.timers?.clearInterval ?? clearInterval;
    const timers = {
      setInterval: ((fn: () => void, ms?: number) => {
        if (gen.retired) return {} as ReturnType<typeof setInterval>; // SAFETY: 已退休代际的哨兵句柄，核心库只把它交给 clearInterval，不会解引用
        const h = baseSet(fn, ms);
        gen.handles.add(h);
        return h;
      }) as typeof setInterval,
      clearInterval: ((h: ReturnType<typeof setInterval>) => { gen.handles.delete(h); baseClear(h); }) as typeof clearInterval,
    };
    // 退休代际的 fetch 也短路（P1-1 补充）：旧 client 的 inflight poll 收 404 后会在
    // 已停止的 client 内部重新 start()—— timers 包装能阻止定时器复活，但注册 HTTP
    // 请求本身仍会发出（旧地址+旧令牌）。退休后的代际一律拒绝新请求，旧 client
    // 的 start 失败路径只 setState('offline')+onError，均被代际守卫拦住，无副作用。
    // SAFETY: 全局 fetch 满足 FetchLike 子集（返回带 status/json 的 Response），与核心库同款断言；测试可注入替身
    const baseFetch = this.deps.fetch ?? (fetch as unknown as NonNullable<WorkbenchServiceDeps['fetch']>);
    const guardedFetch: NonNullable<WorkbenchServiceDeps['fetch']> = (url, init) => {
      if (gen.retired) return Promise.reject(new Error('workbench client retired'));
      return baseFetch(url, init);
    };
    // handlers 全部带代际守卫：旧 client 的迟到回调不得污染新 client 状态（P1-1）。
    const client = new WorkbenchClient(
      {
        baseUrl: this.config.baseUrl,
        token,
        deviceId: this.config.deviceId,
        deviceName: this.config.deviceName || 'pi-desktop',
      },
      this.storage(),
      {
        onNotifications: notes => {
          if (this.client !== client) return;
          this.notifications = [...this.notifications, ...notes].slice(-100);
          this.deps.onNotifications?.(notes);
        },
        onStateChange: () => { if (this.client === client) this.emitStatus(); },
        onError: e => {
          if (this.client !== client) return;
          this.lastError = String((e as Error)?.message ?? e);
          this.deps.log?.(`[workbench] ${this.lastError}`);
          this.emitStatus();
        },
      },
      { fetch: guardedFetch, timers },
    );
    this.generations.set(client, gen);
    this.client = client;
    try {
      await client.start();
    } catch (e) {
      if (this.client === client) {
        this.lastError = String((e as Error)?.message ?? e);
        this.deps.log?.(`[workbench] start failed: ${this.lastError}`);
      }
    }
    // start 迟到完成时若已被 configure/dispose 替换：补停，不让旧 client 挂着轮询。
    if (this.client !== client) {
      this.retireGeneration(client);
      client.stop();
      return;
    }
    this.emitStatus();
  }

  private emitStatus(): void {
    this.deps.onStatus?.(this.status());
  }

  async decide(approvalId: string, decision: 'approved' | 'rejected', reason: string): Promise<WorkbenchDecision> {
    if (!this.client) throw new Error('工作台未连接，请先在设置中启用并保存');
    if (typeof approvalId !== 'string' || !approvalId.trim() || approvalId.length > 200) throw new Error('审批标识无效');
    if (decision !== 'approved' && decision !== 'rejected') throw new Error('无效的审批决策');
    if (typeof reason !== 'string' || reason.length > 2000) throw new Error('审批理由无效');
    const result = await this.client.decide(approvalId.trim(), decision, reason) as { ok?: boolean; replayed?: boolean };
    // 严格契约判定（P2-1）：服务端 200 但 body 缺 ok 字段不视为成功，
    // 审批是敏感操作，不得对非契约响应乐观兜底。
    return { ok: result?.ok === true, replayed: result?.replayed === true };
  }

  /** 退出：停止轮询并尽力发离线心跳（核心库 stop 已处理）。 */
  dispose(): void {
    this.stopClient();
  }
}
