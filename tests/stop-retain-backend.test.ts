import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { PiBackend } from '../src/main/pi/backend';
import { SessionIndex } from '../src/main/pi/session-index';
import type { PiEvent } from '../src/shared/pi';
import type { PiImage } from '../src/shared/composer';

const roots: string[] = [], backends: PiBackend[] = [];
afterEach(() => { backends.splice(0).forEach(b => b.dispose()); roots.splice(0).forEach(p => fs.rmSync(p, { recursive: true, force: true })); });
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-stop-retain-')); roots.push(root);
  const owned = path.join(root, 'desktop'); fs.mkdirSync(owned, { recursive: true });
  const index = new SessionIndex([root, owned], owned);
  const events: PiEvent[] = [];
  const backend = new PiBackend({ executable: path.resolve('tests/fixtures/fake-pi.mjs'), version: '0.85.1', supported: true, agentDir: root, sessionDirs: [root], diagnostics: [] }, index, owned, path.resolve('extensions/desktop-policy/index.mjs'), e => events.push(structuredClone(e)));
  backends.push(backend);
  return { root, events, backend };
}
const imgA: PiImage = { type: 'image', mimeType: 'image/png', data: 'aGk=' };

// R-session-09：停止 = 只取消当前回合；追问队列（含图片）原样保留、不自动发出，
// 用户随后可逐条「立即」发送（带图）或继续补充新 prompt。
it('stop(retainQueue) keeps queued inputs incl. images, never auto-sends, and queueEdit now re-sends one with its image', async () => {
  const { root, backend } = setup();
  const run = await backend.connect({ cwd: root, trustProject: false, permission: 'ask' });
  const client = (backend as any).get(run.key).client;
  const promptLog = async () => client.request('prompt_log');

  await backend.prompt(run.key, '/long', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].status).toBe('running'));
  await backend.prompt(run.key, '排队一：带截图', 'followUp', [imgA]);
  await backend.prompt(run.key, '排队二：纯文本', 'followUp');
  await vi.waitFor(() => expect(backend.runs()[0].queue?.length).toBe(2));

  const result = await backend.stop(run.key, true);
  expect(result.followUp).toEqual(['排队一：带截图', '排队二：纯文本']);
  const view = backend.runs()[0];
  expect(view.status).toBe('idle');
  // 队列原样保留，图片随项保留（修前：retainQueue=false 清空队列，图片随 queueImages 一起丢）
  expect(view.queue?.map(q => q.text)).toEqual(['排队一：带截图', '排队二：纯文本']);
  expect(view.queue?.[0]?.images).toEqual([imgA]);

  // 停止后不自动发出任何排队项（等待用户指令）
  const sentBefore = (await promptLog()).length;
  await new Promise(r => setTimeout(r, 300));
  expect((await promptLog()).length).toBe(sentBefore);

  // 用户逐条「立即」：只发第一项（steer 语义，图片随 prompt 重发），其余保留
  await backend.queueEdit(run.key, { type: 'now', index: 0, images: backend.runs()[0].queue?.[0]?.images });
  await vi.waitFor(async () => {
    const last = (await promptLog()).at(-1);
    expect(last?.message).toBe('排队一：带截图');
  });
  const last = (await promptLog()).at(-1);
  expect(last.behavior).toBe('steer');
  expect(last.images).toHaveLength(1);
  await vi.waitFor(() => expect(backend.runs()[0].queue?.map(q => q.text)).toEqual(['排队二：纯文本']));
}, 20000);
