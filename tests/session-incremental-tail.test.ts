import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionIndex } from '../src/main/pi/session-index';

const roots: string[] = [];
const temp = () => { const p = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-inc-')); roots.push(p); return p; };
afterEach(() => { roots.splice(0).forEach(p => fs.rmSync(p, { recursive: true, force: true })); });
const header = { type: 'session', version: 3, id: 's', cwd: '/p' };
const write = (file: string, entries: unknown[]) => fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');

// 大会话流式期间 history() 走增量 tail 解析：不再全量重读（几百 ms 主进程阻塞），
// 也不重复消费（此前一版把 pendingTail 的字节重复计入下一次读取，行被静默丢弃）。
describe('incremental tail parsing', () => {
  it('consumes appended lines without re-reading and without duplication', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    const line = (id: string) => ({ type: 'message', id, parentId: null, message: { role: 'assistant', content: id } });
    write(file, [header, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'go' } }]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    // 第一轮增量：两条完整行
    fs.appendFileSync(file, [line('b'), line('c')].map(e => JSON.stringify(e)).join('\n') + '\n');
    let h = index.history(key);
    expect(h.entries.map(e => e.id)).toEqual(['a', 'b', 'c']);
    // 第二轮增量：一条完整行 + 一条未成行（无结尾换行）——下次补齐后才消费
    fs.appendFileSync(file, JSON.stringify(line('d')) + '\n' + JSON.stringify(line('e')));
    h = index.history(key);
    expect(h.entries.map(e => e.id)).toEqual(['a', 'b', 'c', 'd']); // e 未成行不消费
    fs.appendFileSync(file, '\n');
    h = index.history(key);
    expect(h.entries.map(e => e.id)).toEqual(['a', 'b', 'c', 'd', 'e']); // 补 \n 后落地，不丢不重
    expect(h.entries.filter(e => e.id === 'b')).toHaveLength(1);
  });

  it('skips damaged lines with a stable warning and keeps counting across increments', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    write(file, [header, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'go' } }]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    fs.appendFileSync(file, 'not-json\n');
    expect(index.history(key).session.warnings.join()).toContain('增量段跳过 1 行损坏');
    fs.appendFileSync(file, 'still-bad\n');
    const h = index.history(key);
    expect(h.session.warnings.filter(w => w.includes('增量段跳过'))).toHaveLength(1); // 汇总为一条，不无限增长
    expect(h.session.warnings.join()).toContain('增量段跳过 2 行损坏'); // 且跨增量累计
  });

  it('falls back to a full re-parse when the file shrinks (replaced/truncated)', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    const line = (id: string) => ({ type: 'message', id, parentId: null, message: { role: 'assistant', content: id } });
    write(file, [header, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'go' } }, line('b'), line('c')]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    expect(index.history(key).entries).toHaveLength(3);
    write(file, [header, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'go' } }]); // 截断
    expect(index.history(key).entries).toHaveLength(1);
  });

  it('replaces the history object only when new lines land (renderer identity contract)', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    write(file, [header, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'go' } }]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    const before = index.history(key);
    // 未成行追加：无新增完整行 → 引用不变（避免渲染层无谓重算）
    fs.appendFileSync(file, '{"type":"message","id":"b"');
    expect(index.history(key)).toBe(before);
    // 落地：引用必须变化（history 消费方依赖对象身份感知更新）
    fs.appendFileSync(file, ',"x":1}\n'); // 续上合法 JSON
    const after = index.history(key);
    expect(after).not.toBe(before);
    expect(after.entries.map(e => e.id)).toEqual(['a', 'b']);
  });
});

// 回归（review P1）：rename-replace（新 inode、size 更大）曾把替换误判为追加并污染
// stamp，scan() 永不纠正——持久性静默错误历史。同尺寸原地改写曾静默吞掉。
it('full re-parses when the file is replaced via rename (new inode) or rewritten in place', () => {
  const root = temp(), file = path.join(root, 's.jsonl');
  const line = (id: string) => ({ type: 'message', id, parentId: null, message: { role: 'assistant', content: id } });
  write(file, [header, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'go' } }, line('old')]);
  const index = new SessionIndex([root], root);
  const key = index.scan()[0].key;
  expect(index.history(key).entries.map(e => e.id)).toEqual(['a', 'old']);
  // rename-replace：新 inode、更大内容
  const replacement = path.join(root, 'replacement.jsonl');
  write(replacement, [header, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'go' } }, line('new1'), line('new2')]);
  fs.renameSync(replacement, file);
  expect(index.history(key).entries.map(e => e.id)).toEqual(['a', 'new1', 'new2']);
  // 同尺寸原地改写（mtime 变化）：无法廉价判别 → 回退全量，内容以新为准
  const sameSize = fs.readFileSync(file, 'utf8').replace('"new2"', '"n2w2"');
  fs.writeFileSync(file, sameSize);
  fs.utimesSync(file, new Date(), new Date(Date.now() + 50));
  expect(index.history(key).entries.map(e => e.id)).toEqual(['a', 'new1', 'n2w2']);
});

// 回归（review P2）：header-only 首扫 + 首条 user 经增量落地 → 派生标题，不再「未命名」
it('derives the session title from the first user message landing via increments', () => {
  const root = temp(), file = path.join(root, 's.jsonl');
  write(file, [header]);
  const index = new SessionIndex([root], root);
  const key = index.scan()[0].key;
  expect(index.history(key).session.name).toBe('未命名 pi 会话');
  fs.appendFileSync(file, JSON.stringify({ type: 'message', id: 'u', parentId: null, message: { role: 'user', content: '帮我分析这段报错日志' } }) + '\n');
  expect(index.history(key).session.name).toBe('帮我分析这段报错日志');
});

// 「进程」区块跨窗口持久（2026-10-18）：主进程 lastPlan 从全量 entries 提取最后一次
// 成功的 desktop_update_plan 结果。真实 jsonl 形态：toolResult 是独立 entry，
// toolName 在 message 层——此前误扫 message.content 里的 block，一次都扫不到。
describe('history.plan extraction (desktop_update_plan)', () => {
  it('extracts the last successful plan from toolResult entries (message-level toolName)', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    const planResult = (id: string, parentId: string, plan: unknown[]) => ({
      type: 'message', id, parentId,
      message: { role: 'toolResult', toolCallId: `call_${id}`, toolName: 'desktop_update_plan', content: [{ type: 'text', text: JSON.stringify({ plan }) }] },
    });
    // 500+ 条填充，把清单调用挤出 tail 窗口——模拟长任务早期建板
    const fillers = Array.from({ length: 520 }, (_, i) => ({ type: 'message', id: `f${i}`, parentId: null, message: { role: 'assistant', content: `filler ${i}` } }));
    write(file, [
      header,
      { type: 'message', id: 'u0', parentId: null, message: { role: 'user', content: 'do it' } },
      { type: 'message', id: 'c1', parentId: 'u0', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_p1', name: 'desktop_update_plan', arguments: { plan: [] } }] } },
      planResult('p1', 'c1', [{ step: '旧任务', status: 'completed' }]),
      ...fillers,
      { type: 'message', id: 'c2', parentId: 'f519', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_p2', name: 'desktop_update_plan', arguments: { plan: [] } }] } },
      planResult('p2', 'c2', [{ step: '新任务A', status: 'completed' }, { step: '新任务B', status: 'in_progress' }]),
    ]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    const h = index.history(key, undefined, { tail: 500 });
    expect(h.plan).toEqual([{ step: '新任务A', status: 'completed' }, { step: '新任务B', status: 'in_progress' }]);
  });

  it('全 completed 的计划跨轮（其后有新 user 消息）不再残留显示', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    const planResult = (id: string, parentId: string, plan: unknown[]) => ({
      type: 'message', id, parentId,
      message: { role: 'toolResult', toolCallId: `call_${id}`, toolName: 'desktop_update_plan', content: [{ type: 'text', text: JSON.stringify({ plan }) }] },
    });
    write(file, [
      header,
      { type: 'message', id: 'u0', parentId: null, message: { role: 'user', content: '第一个任务' } },
      { type: 'message', id: 'c1', parentId: 'u0', message: { role: 'assistant', content: 'ok' } },
      planResult('p1', 'c1', [{ step: 'A', status: 'completed' }, { step: 'B', status: 'completed' }]),
      // 新一轮开始：上面那份全 completed 的计划不该再挂着
      { type: 'message', id: 'u1', parentId: 'p1', message: { role: 'user', content: '第二个任务（没建计划）' } },
      { type: 'message', id: 'c2', parentId: 'u1', message: { role: 'assistant', content: 'done' } },
    ]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    expect(index.history(key).plan).toBeUndefined();
  });

  // 口径修正（2026-12-24）：本条原断言「未完成计划跨轮保留」，与 R-plan-01「新一轮还没建清单时
  // 显示空，不复活旧任务的清单」直接冲突，也与 renderer conversationPlan 的轮次边界不一致——
  // 实时解析在新轮次返回空，主进程 fallback 却把旧清单复活，用户看到交付后的「1/8」。统一为只显示当前轮。
  it('未完成（in_progress/pending）的旧轮次清单跨轮同样不保留', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    const planResult = (id: string, parentId: string, plan: unknown[]) => ({
      type: 'message', id, parentId,
      message: { role: 'toolResult', toolCallId: `call_${id}`, toolName: 'desktop_update_plan', content: [{ type: 'text', text: JSON.stringify({ plan }) }] },
    });
    write(file, [
      header,
      { type: 'message', id: 'u0', parentId: null, message: { role: 'user', content: '长任务' } },
      { type: 'message', id: 'c1', parentId: 'u0', message: { role: 'assistant', content: 'ok' } },
      planResult('p1', 'c1', [{ step: 'A', status: 'in_progress' }, { step: 'B', status: 'pending' }]),
      { type: 'message', id: 'u1', parentId: 'p1', message: { role: 'user', content: '继续' } },
      { type: 'message', id: 'c2', parentId: 'u1', message: { role: 'assistant', content: 'continue' } },
    ]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    expect(index.history(key).plan).toBeUndefined();
  });

  // 回归（2026-12-24 用户实报）：旧轮次留下的「1/8」在结果交付后仍挂在「进程」区。
  // R-plan-01 要求「新一轮还没建清单时显示空，不复活旧任务的清单」——未完成不是豁免理由。
  it('未完成的旧轮次清单同样不复活（R-plan-01：不显示上一轮进度）', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    write(file, [
      header,
      { type: 'message', id: 'u0', parentId: null, message: { role: 'user', content: '第一个任务' } },
      { type: 'message', id: 'c1', parentId: 'u0', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_p1', name: 'desktop_update_plan', arguments: { plan: [] } }] } },
      { type: 'message', id: 'p1', parentId: 'c1', message: { role: 'toolResult', toolCallId: 'call_p1', toolName: 'desktop_update_plan', content: [{ type: 'text', text: JSON.stringify({ plan: [{ step: 'A', status: 'completed' }, { step: 'B', status: 'in_progress' }, { step: 'C', status: 'pending' }] }) }] } },
      { type: 'message', id: 'a1', parentId: 'p1', message: { role: 'assistant', content: '第一个任务已交付' } },
      // 新一轮：没有写任何清单，旧进度不得冒充当前进度
      { type: 'message', id: 'u1', parentId: 'a1', message: { role: 'user', content: '第二个任务（没建计划）' } },
      { type: 'message', id: 'a2', parentId: 'u1', message: { role: 'assistant', content: '第二个任务的回答' } },
    ]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    expect(index.history(key).plan).toBeUndefined();
  });

  // 同 bug 的增量形态：memo 复用旧 plan 时，过期判定必须随最新的轮次边界重算，
  // 否则「流式追加一条 user 消息」不会让旧清单失效（全量重扫才会）。
  it('增量追加新 user 消息后旧清单立即过期（memo 增量路径）', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    write(file, [
      header,
      { type: 'message', id: 'u0', parentId: null, message: { role: 'user', content: '长任务' } },
      { type: 'message', id: 'c1', parentId: 'u0', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call_p1', name: 'desktop_update_plan', arguments: { plan: [] } }] } },
      { type: 'message', id: 'p1', parentId: 'c1', message: { role: 'toolResult', toolCallId: 'call_p1', toolName: 'desktop_update_plan', content: [{ type: 'text', text: JSON.stringify({ plan: [{ step: 'A', status: 'in_progress' }, { step: 'B', status: 'pending' }] }) }] } },
    ]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    // 同一轮内：清单可见（跨 tail 窗口持久是既有能力，不能修丢）
    expect(index.history(key).plan).toEqual([{ step: 'A', status: 'in_progress' }, { step: 'B', status: 'pending' }]);
    const appended = [
      { type: 'message', id: 'u1', parentId: 'p1', message: { role: 'user', content: '另一个任务' } },
      { type: 'message', id: 'a2', parentId: 'u1', message: { role: 'assistant', content: 'done' } },
    ];
    fs.appendFileSync(file, appended.map(e => JSON.stringify(e)).join('\n') + '\n');
    expect(index.history(key).plan).toBeUndefined();
  });

  it('新一轮重建清单后显示新清单（不误伤当前轮次）', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    const planResult = (id: string, parentId: string, plan: unknown[]) => ({
      type: 'message', id, parentId,
      message: { role: 'toolResult', toolCallId: `call_${id}`, toolName: 'desktop_update_plan', content: [{ type: 'text', text: JSON.stringify({ plan }) }] },
    });
    write(file, [
      header,
      { type: 'message', id: 'u0', parentId: null, message: { role: 'user', content: '旧任务' } },
      planResult('p1', 'u0', [{ step: '旧步骤', status: 'in_progress' }]),
      { type: 'message', id: 'u1', parentId: 'p1', message: { role: 'user', content: '新任务' } },
      planResult('p2', 'u1', [{ step: '新步骤A', status: 'completed' }, { step: '新步骤B', status: 'in_progress' }]),
      { type: 'message', id: 'a2', parentId: 'p2', message: { role: 'assistant', content: '进行中' } },
    ]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    expect(index.history(key).plan).toEqual([{ step: '新步骤A', status: 'completed' }, { step: '新步骤B', status: 'in_progress' }]);
  });

  it('ignores malformed plan payloads and keeps scanning', () => {
    const root = temp(), file = path.join(root, 's.jsonl');
    write(file, [
      header,
      { type: 'message', id: 'c0', parentId: null, message: { role: 'assistant', content: 'x' } },
      { type: 'message', id: 'bad', parentId: 'c0', message: { role: 'toolResult', toolCallId: 'x', toolName: 'desktop_update_plan', content: [{ type: 'text', text: '{"plan":"不是数组"}' }] } },
      { type: 'message', id: 'good', parentId: 'bad', message: { role: 'toolResult', toolCallId: 'y', toolName: 'desktop_update_plan', content: [{ type: 'text', text: '{"plan":[{"step":"唯一","status":"pending"}]}' }] } },
    ]);
    const index = new SessionIndex([root], root);
    const key = index.scan()[0].key;
    // renderer 的 history 调用总带 tail（首屏分页契约）；plan 只在 wireLite 路径附发。
    const h = index.history(key, undefined, { tail: 500 });
    expect(h.plan).toEqual([{ step: '唯一', status: 'pending' }]);
  });
});
