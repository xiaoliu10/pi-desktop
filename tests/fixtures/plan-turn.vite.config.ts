// 计划轮次边界 harness：复用仓库 vite.config.ts（react 插件、别名、root），只追加一个虚拟模块，
// 把「真实主进程 SessionIndex 解析真实会话文件」得到的 history.plan 交给浏览器。
// 这样真实 Chromium 中的 ConversationStatusPanel 消费的是生产同一条数据链，而不是手抄 fixture。
// 跑法：npx vite --config tests/fixtures/plan-turn.vite.config.ts --host 127.0.0.1 --port 5203 --strictPort
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeConfig } from 'vite';
import base from '../../vite.config';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');

const header = { type: 'session', version: 3, id: 's', cwd: '/fixture' };
const user = (id, parentId, text) => ({ type: 'message', id, parentId, message: { role: 'user', content: text } });
const say = (id, parentId, text) => ({ type: 'message', id, parentId, message: { role: 'assistant', content: text } });
const planResult = (id, parentId, plan) => ({ type: 'message', id, parentId, message: { role: 'toolResult', toolCallId: 'call_' + id, toolName: 'desktop_update_plan', content: [{ type: 'text', text: JSON.stringify({ plan }) }] } });
const EIGHT = [{ step: '步骤 1', status: 'completed' }, { step: '步骤 2', status: 'in_progress' }, ...Array.from({ length: 6 }, (_, i) => ({ step: '步骤 ' + (i + 3), status: 'pending' }))];

function transcript(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-turn-'));
  fs.writeFileSync(path.join(dir, 's.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return dir;
}

const CASES = {
  stale: transcript([header, user('u0', null, '第一个任务'), planResult('p1', 'u0', EIGHT), say('a1', 'p1', '已交付'), user('u1', 'a1', '第二个任务（没建清单）'), say('a2', 'u1', '第二个回答')]),
  current: transcript([header, user('u0', null, '长任务'), planResult('p1', 'u0', EIGHT), say('a1', 'p1', '进行中')]),
};

const dataPlugin = () => ({
  name: 'plan-turn-data',
  configureServer(server) {
    // 页面里 page.evaluate 的动态 import 不经过 vite 的 import 重写，因此用中间件端点下发，
    // 浏览器按绝对路径 fetch —— 数据仍来自真实 SessionIndex 解析真实会话文件。
    server.middlewares.use('/plan-turn-data.json', async (_req, res) => {
      try {
        const { SessionIndex } = await server.ssrLoadModule(path.join(repoRoot, 'src/main/pi/session-index.ts'));
        const plans = {};
        for (const [name, dir] of Object.entries(CASES)) {
          const index = new SessionIndex([dir], dir);
          const key = index.scan()[0].key;
          plans[name] = index.history(key).plan ?? null;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ plans }));
      } catch (error) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String((error && error.message) || error) }));
      }
    });
  },
});

export default mergeConfig(base, { plugins: [dataPlugin()] });
