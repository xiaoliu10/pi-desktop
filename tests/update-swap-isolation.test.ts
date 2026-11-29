import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { cleanupSwapResidue, SWAP_STAGING_DIRNAME, swapAppBundle } from '../src/main/update-apply';

const roots: string[] = [];
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-update-'));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function app(version: string, complete = true) {
  const bundle = path.join(temp(), 'Example.app');
  fs.mkdirSync(path.join(bundle, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'Contents/Info.plist'), version);
  if (complete) {
    fs.mkdirSync(path.join(bundle, 'Contents/MacOS'));
    fs.writeFileSync(path.join(bundle, 'Contents/MacOS/Example'), version, { mode: 0o755 });
  }
  return bundle;
}
function archive(bundle: string) {
  const zip = path.join(temp(), 'update.zip');
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', bundle, zip]);
  return zip;
}
function expectOriginal(bundle: string) {
  expect(fs.readFileSync(path.join(bundle, 'Contents/Info.plist'), 'utf8')).toBe('old');
  expect(fs.readFileSync(path.join(bundle, 'Contents/MacOS/Example'), 'utf8')).toBe('old');
  expect(fs.readdirSync(path.dirname(bundle))).toEqual(['Example.app']);
}
it('leaves the installed bundle intact on extraction failure', async () => {
  const bundle = app('old');
  await expect(swapAppBundle({ bundlePath: bundle, zipPath: path.join(temp(), 'missing.zip') })).rejects.toThrow(/解压更新包失败/);
  expectOriginal(bundle);
});
it('rejects an incomplete bundle before moving the old one', async () => {
  const bundle = app('old');
  await expect(swapAppBundle({ bundlePath: bundle, zipPath: archive(app('new', false)) })).rejects.toThrow(/不完整/);
  expectOriginal(bundle);
});
it('checks a separate staging directory before swapping a complete app', async () => {
  const bundle = app('old');
  let staging = '';
  await swapAppBundle({ bundlePath: bundle, zipPath: archive(app('new')), onStaged(dir) {
    staging = fs.realpathSync(dir);
    expectOriginal(bundle);
  } });
  expect(staging).toBeTruthy();
  expect(staging.startsWith(fs.realpathSync(path.dirname(bundle)) + path.sep)).toBe(false);
  expect(fs.existsSync(staging)).toBe(false);
  expect(fs.readFileSync(path.join(bundle, 'Contents/MacOS/Example'), 'utf8')).toBe('new');
});
it('removes leftover staging directories without changing the installed bundle', () => {
  const bundle = app('old');
  fs.mkdirSync(path.join(path.dirname(bundle), SWAP_STAGING_DIRNAME + 'test'));
  cleanupSwapResidue(bundle);
  expectOriginal(bundle);
});
