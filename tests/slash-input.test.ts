import { describe, expect, it } from 'vitest';
import { classifySlashInput, slashCommandName, visibleSlashCommands } from '../src/shared/slash-input';
import type { PiCommand } from '../src/shared/pi';

const commands: PiCommand[] = [
  { name: 'skill:truck-image-recognition', description: '货车图片识别', source: 'skill' },
  { name: 'meeting-notes', description: '会议纪要模板', source: 'prompt' },
  { name: 'goal', description: '目标管理', source: 'extension' },
  { name: 'plan', description: '计划模式', source: 'extension' },
  { name: 'legacy', description: '老版本命令，无 source' },
];

describe('slashCommandName', () => {
  it('extracts the command token without the leading slash', () => {
    expect(slashCommandName('/skill:truck-image-recognition 识别这批图')).toBe('skill:truck-image-recognition');
    expect(slashCommandName('  /goal  做一个工作台')).toBe('goal');
    expect(slashCommandName('/compact')).toBe('compact');
    expect(slashCommandName('普通输入')).toBeUndefined();
    expect(slashCommandName('   普通输入')).toBeUndefined();
    expect(slashCommandName('/')).toBeUndefined();
  });
});

describe('classifySlashInput', () => {
  it('marks ordinary text as plain', () => {
    expect(classifySlashInput('用货车识别技能完成分类', commands).kind).toBe('plain');
    expect(classifySlashInput('  普通输入 / 中间的斜杠', commands).kind).toBe('plain');
  });

  it('treats skill commands as text expansion (safe inside orchestrator/plan)', () => {
    const decision = classifySlashInput('/skill:truck-image-recognition 识别这批图', commands);
    expect(decision).toEqual({ kind: 'text-expansion', commandName: 'skill:truck-image-recognition' });
  });

  it('treats prompt templates as text expansion', () => {
    expect(classifySlashInput('/meeting-notes 今天的评审', commands)).toEqual({
      kind: 'text-expansion',
      commandName: 'meeting-notes',
    });
  });

  it('rejects extension commands that start their own turn', () => {
    expect(classifySlashInput('/goal 做一个工作台', commands)).toEqual({
      kind: 'extension-command',
      commandName: 'goal',
    });
    expect(classifySlashInput('/plan', commands).kind).toBe('extension-command');
  });

  it('fails closed for a known command whose source is missing or unknown', () => {
    expect(classifySlashInput('/legacy', commands)).toEqual({
      kind: 'extension-command',
      commandName: 'legacy',
    });
  });

  it('does not judge unknown commands on the Desktop side; the kernel gets the raw text', () => {
    expect(classifySlashInput('/something-new arg', commands)).toEqual({
      kind: 'unknown-command',
      commandName: 'something-new',
    });
  });
});

describe('visibleSlashCommands', () => {
  it('keeps every command outside orchestrator mode', () => {
    expect(visibleSlashCommands(commands, false).map((c) => c.name)).toEqual(commands.map((c) => c.name));
  });

  it('shows only text-expansion commands inside orchestrator mode', () => {
    expect(visibleSlashCommands(commands, true).map((c) => c.name)).toEqual([
      'skill:truck-image-recognition',
      'meeting-notes',
    ]);
  });
});
