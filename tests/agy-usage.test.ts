import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAgyUsage } from '../src/main/pi/agy-usage';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

type Result = { stdout?: string; error?: { code?: string; killed?: boolean }; stderr?: string };
const reply = (result: Result) => (_file: string, _args: string[], _options: unknown, done: (error: unknown, stdout: string, stderr: string) => void) => {
  queueMicrotask(() => done(result.error ?? null, result.stdout ?? '', result.stderr ?? ''));
  return { stdin: { end: vi.fn() } };
};
const bucket = (window: string, remaining_fraction: unknown, reset_time?: string) => ({ name: 'Limit remaining', window, remaining_fraction, reset_time });
const quota = (buckets: unknown[]) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets }] } }, account: 'test-key' });

beforeEach(() => {
  execFile.mockReset();
  execFile.mockImplementationOnce(reply({ stdout: '1.5.22\n' }));
});

describe('agy account quota', () => {
  it('calls only the installed CLI with fixed arguments and returns quota without other payload fields', async () => {
    execFile.mockImplementationOnce(reply({ stdout: quota([
      bucket('5h', 0.42, '2026-12-03T12:00:00Z'),
      bucket('weekly', 0, '1970-01-01T00:00:00Z'),
      bucket('new-window', 1),
      bucket('invalid', 1.5),
    ]) }));
    expect(await loadAgyUsage()).toEqual({ status: 'ok', checkedAt: expect.any(Number), groups: [{ name: 'Gemini Models', buckets: [
      { name: 'Limit remaining', window: '5h', remainingFraction: 0.42, resetAt: 1796299200000 },
      { name: 'Limit remaining', window: 'weekly', remainingFraction: 0 },
      { name: 'Limit remaining', window: 'new-window', remainingFraction: 1 },
    ] }] });
    expect(execFile.mock.calls.map(([file, args]) => [file, args])).toEqual([['agy', ['--version']], ['agy', ['usage', '--json']]]);
    for (const [, , opts] of execFile.mock.calls) expect(opts).toMatchObject({ shell: false, windowsHide: true, timeout: expect.any(Number), maxBuffer: expect.any(Number) });
  });

  it('shares in-flight queries and reloads after they finish', async () => {
    execFile.mockImplementationOnce(reply({ stdout: quota([bucket('5h', 0.5)]) }));
    const first = loadAgyUsage();
    expect(loadAgyUsage()).toBe(first);
    await expect(first).resolves.toMatchObject({ status: 'ok' });
    expect(execFile).toHaveBeenCalledTimes(2);
    execFile.mockImplementationOnce(reply({ stdout: '1.5.22' }));
    execFile.mockImplementationOnce(reply({ stdout: quota([bucket('5h', 0.25)]) }));
    expect(await loadAgyUsage()).toMatchObject({ status: 'ok', groups: [{ buckets: [{ remainingFraction: 0.25 }] }] });
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it('does not pass usage as a positional prompt to an older CLI', async () => {
    execFile.mockReset().mockImplementationOnce(reply({ stdout: '1.5.21' }));
    expect(await loadAgyUsage()).toEqual({ status: 'unsupported' });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('reports a missing executable', async () => {
    execFile.mockReset().mockImplementationOnce(reply({ error: { code: 'ENOENT' } }));
    expect(await loadAgyUsage()).toEqual({ status: 'missing' });
  });

  it.each<{ output: Result; status: string }>([
    { output: { error: { killed: true } }, status: 'timeout' },
    { output: { error: { code: '1' }, stderr: 'Authentication required. Sign in again. test-key' }, status: 'signed-out' },
    { output: { stdout: JSON.stringify({ status: 'ERROR', response: 'Not authenticated' }) }, status: 'signed-out' },
    { output: { stdout: 'not json: test-key' }, status: 'failed' },
    { output: { stdout: quota([bucket('5h', null)]) }, status: 'empty' },
    { output: { error: { code: '1' }, stderr: 'backend unavailable test-key' }, status: 'failed' },
  ])('reports $status without forwarding raw CLI output', async ({ output, status }) => {
    execFile.mockImplementationOnce(reply(output));
    expect(await loadAgyUsage()).toEqual({ status });
  });
});
