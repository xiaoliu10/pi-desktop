import { describe, expect, it } from 'vitest';
import { displayAccessMode } from '../src/shared/access-mode';

/** R-collab-05：编排对用户透明——模式菜单显示用户的选择，不是内部规划相位的 plan。 */
describe('displayAccessMode', () => {
  it('编排会话显示用户选择的模式，而不是内部 plan 相位', () => {
    expect(displayAccessMode({ userMode: 'fullAccess', accessMode: 'plan' })).toBe('fullAccess');
    expect(displayAccessMode({ userMode: 'autoEdit', accessMode: 'plan' })).toBe('autoEdit');
  });
  it('非编排会话沿用实际 accessMode', () => {
    expect(displayAccessMode({ accessMode: 'plan' })).toBe('plan');
    expect(displayAccessMode({ accessMode: 'fullAccess' })).toBe('fullAccess');
  });
  it('无 run 时返回 undefined（走草稿/偏好回退）', () => {
    expect(displayAccessMode(undefined)).toBeUndefined();
  });
});
