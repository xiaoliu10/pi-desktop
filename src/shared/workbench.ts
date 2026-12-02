/**
 * Synapse 员工工作台（C/S 瘦客户端）的跨进程契约。
 *
 * 服务端是唯一真源：物料/产物/记忆/知识库/对话都不落到客户端本地。
 * 本地只持久化「设备标识 + 拉取游标」等可重建状态，以及连接配置（令牌加密落盘）。
 * 核心客户端逻辑在 src/main/workbench/workbench-client.ts（独立、可注入 fetch/timers 测试）。
 */

export type WorkbenchConnectionState = 'offline' | 'registering' | 'online';

/** 服务端推送的一条工作台通知（审批通知 kind='approval'，ref_id=审批 id）。 */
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

/** 持久化到 userData 的连接配置；令牌经 Electron safeStorage 加密落盘（与 tunnel 同款：
 * safeStorage 不可用的平台走 secrets.ts 的 marked 回退，非真加密），current/status 永不回传令牌。 */
export interface WorkbenchConfig {
  enabled: boolean;
  baseUrl: string;
  tokenEncrypted?: string;
  deviceId: string;
  deviceName: string;
}

/** 渲染层读取的脱敏配置：令牌以 hasToken 布尔暴露，绝不回传明文或密文。 */
export interface WorkbenchConfigView {
  enabled: boolean;
  baseUrl: string;
  hasToken: boolean;
  deviceId: string;
  deviceName: string;
}

/** 保存配置入参：token 传明文（空/缺省 = 保留已存令牌）；deviceId 由主进程生成，渲染层不传。 */
export interface WorkbenchConfigPatch {
  enabled?: boolean;
  baseUrl?: string;
  deviceName?: string;
  token?: string;
}

export interface WorkbenchStatus {
  enabled: boolean;
  state: WorkbenchConnectionState;
  baseUrl?: string;
  error?: string;
}

/** decide 结果：ok + 服务端回放标记（幂等重放时 replayed=true）。 */
export interface WorkbenchDecision {
  ok: boolean;
  replayed?: boolean;
}

export const DEFAULT_WORKBENCH_CONFIG: WorkbenchConfig = {
  enabled: false,
  baseUrl: '',
  deviceId: '',
  deviceName: '',
};
