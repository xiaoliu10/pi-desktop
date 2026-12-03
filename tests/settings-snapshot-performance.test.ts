import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { PiHost } from '../src/main/pi/host';
import { SettingsService } from '../src/main/pi/settings-service';

it('aggregates projects without resolving paths for every project/session pair', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'settings-projects-')));
  try {
    const projects = Array.from({ length: 12 }, (_, index) => path.join(root, 'project-' + index));
    for (const project of projects) fs.mkdirSync(project);
    const alias = path.join(root, 'alias');
    fs.symlinkSync(projects[0], alias, 'junction');
    const missing = path.join(root, 'missing');
    const sessions = projects.flatMap((cwd, index) => Array.from({ length: 40 }, () => ({ cwd: index === 0 ? alias : cwd })));
    fs.writeFileSync(path.join(root, 'desktop-preferences.json'), JSON.stringify({ projects: [{ path: alias, name: 'First' }, { path: projects[0], name: 'Duplicate' }, { path: missing, name: 'Missing' }] }));
    const host = { environment: { agentDir: root }, index: { scan: () => sessions }, resources: () => [] } as unknown as PiHost;
    const service = new SettingsService(host, root, root);
    const realpath = vi.spyOn(fs, 'realpathSync');
    try {
      const { projects: rows } = service.snapshot();
      expect(rows).toEqual([
        { path: projects[0], name: 'First', registered: true, exists: true, sessions: 40 },
        { path: missing, name: 'Missing', registered: true, exists: false, sessions: 0 },
        ...projects.slice(1).map(p => ({ path: p, name: path.basename(p), registered: false, exists: true, sessions: 40 })),
      ]);
      expect(realpath.mock.calls.length).toBeLessThanOrEqual(16);
    } finally {
      realpath.mockRestore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
