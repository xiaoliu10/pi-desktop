export const ACCESS_MODES = ['plan', 'ask', 'autoEdit', 'fullAccess'] as const;
export type AccessMode = typeof ACCESS_MODES[number];
export const isAccessMode = (value: unknown): value is AccessMode => ACCESS_MODES.includes(value as AccessMode);
export const ACCESS_LABELS: Record<AccessMode, string> = { plan: '计划模式', ask: '变更前确认', autoEdit: '自动编辑', fullAccess: '完全访问' };

/** 模式菜单展示的访问模式：编排会话显示用户自己的选择（userMode），
 * 而不是规划/复核相位内部切换的 plan——编排对用户透明。 */
export function displayAccessMode(run?: { userMode?: AccessMode; accessMode?: AccessMode }): AccessMode | undefined {
  return run?.userMode ?? run?.accessMode;
}
