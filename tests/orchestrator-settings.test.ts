import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SettingsService, readEffectiveOrchestratorPair } from '../src/main/pi/settings-service';
import type { PiHost } from '../src/main/pi/host';
import { isOrchestratorPair, type OrchestratorPair } from '../src/shared/orchestrator';

const pair: OrchestratorPair = {
  planner: { provider: 'alpha', modelId: 'shared/id', thinkingLevel: 'high' },
  executor: { provider: 'beta', modelId: 'shared/id' },
  reworkLimit: 0,
};
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(p => fs.rmSync(p, { recursive: true, force: true })));
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-prefs-')));
  roots.push(root);
  const file = path.join(root, 'desktop-preferences.json');
  const service = () => new SettingsService({} as PiHost, root, '');
  return { service, file };
}

it('round trips both role identities, optional thinking and zero reworks, then removes only the pair', () => {
  const { service, file } = fixture();
  service().savePreferences({ orchestratorPair: pair, behavior: 'steer' });
  expect(service().preferences().orchestratorPair).toEqual(pair);
  service().savePreferences({ orchestratorPair: null });
  expect(service().preferences().orchestratorPair).toBeUndefined();
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ behavior: 'steer' });
});

it('resolves the effective pair with project override, global fallback and symlink canonical keys', () => {
  const { service, file } = fixture();
  const global = { ...pair, reworkLimit: 0 };
  const personal = { ...pair, planner: { provider: 'personal', modelId: 'p' } };
  service().savePreferences({ orchestratorPair: global });
  const link = path.join(fs.realpathSync(path.dirname(file)), 'aqa-link');
  const real = path.join(fs.realpathSync(path.dirname(file)), 'aqa-real');
  fs.mkdirSync(real); fs.symlinkSync(real, link);
  service().savePreferences({ orchestratorProjectPair: { cwd: link, pair: personal } });
  expect(readEffectiveOrchestratorPair(path.dirname(file), link)).toEqual(personal);
  expect(readEffectiveOrchestratorPair(path.dirname(file), real)).toEqual(personal);
  service().savePreferences({ orchestratorProjectPair: { cwd: link, pair: null } });
  expect(readEffectiveOrchestratorPair(path.dirname(file), real)).toEqual(global);
  service().savePreferences({ orchestratorPair: null });
  expect(readEffectiveOrchestratorPair(path.dirname(file), real)).toBeUndefined();
});

it('persists project overrides independently and restores inheritance only on explicit removal', () => {
  const {service} = fixture();
  const personal = { ...pair, reworkLimit: 3 };
  service().savePreferences({ orchestratorPair: pair });
  for (const cwd of ['/personal', '/work']) service().savePreferences({ orchestratorProjectPair: { cwd, pair: personal } });
  service().savePreferences({ orchestratorProjectPair: { cwd: '/work', pair: null } });
  expect(service().preferences().orchestratorProjectPairs).toEqual({ '/personal': personal });
  expect(service().preferences().orchestratorPair).toEqual(pair);
});

it.each([
  { planner: { ...pair.planner, provider: ' \t' } },
  { executor: { ...pair.executor, modelId: '' } },
  { planner: { ...pair.planner, thinkingLevel: 'maximum' } },
  ...[undefined, null, '2', -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1].map(reworkLimit => ({ reworkLimit })),
])('refuses invalid pair %o on save and ignores it on read', invalid => {
  const malformed = { ...pair, ...invalid };
  expect(isOrchestratorPair(malformed)).toBe(false);
  const { service, file } = fixture();
  fs.writeFileSync(file, JSON.stringify({ orchestratorPair: malformed }));
  expect(service().preferences().orchestratorPair).toBeUndefined();
  expect(() => service().savePreferences({ orchestratorPair: malformed as OrchestratorPair })).toThrow('配对');
});

it('persists draft modes by composer home owner and removes individual or all overrides', () => {
  const { service } = fixture();
  const modes = { 'home:': true, 'home:/alpha': true, 'home:/beta': false };
  service().savePreferences({ orchestratorDraftModes: modes });
  expect(service().preferences().orchestratorDraftModes).toEqual(modes);
  service().savePreferences({ orchestratorDraftModes: { 'home:/beta': false } });
  expect(service().preferences().orchestratorDraftModes).toEqual({ 'home:/beta': false });
  service().savePreferences({ orchestratorDraftModes: {} });
  expect(service().preferences().orchestratorDraftModes ?? {}).toEqual({});
});

it('rejects malformed draft mode patches atomically and filters invalid stored entries', () => {
  const { service, file } = fixture();
  const corrupted = { 'home:/alpha': true, 'sessionKey': true, 'home:/beta': 'true' };
  fs.writeFileSync(file, JSON.stringify({ orchestratorDraftModes: corrupted }));
  expect(service().preferences().orchestratorDraftModes).toEqual({ 'home:/alpha': true });
  for (const invalid of [null, [], { sessionKey: true }, { 'home:/beta': 1 }]) {
    expect(() => service().savePreferences({ orchestratorPair: pair, orchestratorDraftModes: invalid as Record<string, boolean> })).toThrow();
  }
  expect(service().preferences().orchestratorPair).toBeUndefined();
});
