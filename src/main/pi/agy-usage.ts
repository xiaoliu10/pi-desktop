import { execFile, type ExecFileException } from 'node:child_process';
import os from 'node:os';
import type { AgyQuotaBucket, AgyQuotaGroup, AgyUsageResult } from '../../shared/agy-usage';

const MINIMUM_VERSION = [1, 5, 22];
const signedOut = /authentication (?:required|failed)|not (?:authenticated|logged in|signed in)|(?:please|must) (?:log in|sign in)/i;

function execAgy(args: string[], timeout: number) {
  return new Promise<{ error: ExecFileException | null; stdout: string; stderr: string }>(resolve => {
    const child = execFile('agy', args, {
      cwd: os.homedir(), shell: false, windowsHide: true, encoding: 'utf8', timeout,
      maxBuffer: 256 * 1024, killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    child.stdin?.end();
  });
}

function supportedVersion(output: string): boolean {
  const match = /^(?:v)?(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/.exec(output.trim());
  if (!match) return false;
  for (const [index, minimum] of MINIMUM_VERSION.entries()) {
    const actual = Number(match[index + 1]);
    if (actual !== minimum) return actual > minimum;
  }
  // A pre-release of the minimum version may predate the subcommand.
  return !output.trim().split('+', 1)[0].includes('-');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function label(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 160) : '';
}

function parseBucket(value: unknown): AgyQuotaBucket | undefined {
  const bucket = record(value);
  const remainingFraction = bucket?.remaining_fraction;
  if (typeof remainingFraction !== 'number' || !Number.isFinite(remainingFraction) || remainingFraction < 0 || remainingFraction > 1) return undefined;
  const window = label(bucket?.window);
  const name = label(bucket?.name);
  if (!window && !name) return undefined;
  const resetAt = typeof bucket?.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
  return { name, window, remainingFraction, ...(resetAt > 0 ? { resetAt } : {}) };
}

function parseGroup(value: unknown): AgyQuotaGroup | undefined {
  const group = record(value);
  const name = label(group?.name);
  if (!name || !Array.isArray(group?.buckets)) return undefined;
  const buckets = group.buckets.flatMap(value => parseBucket(value) ?? []);
  return buckets.length ? { name, buckets } : undefined;
}

async function queryUsage(): Promise<AgyUsageResult> {
  // Older releases may interpret an unrecognized subcommand as a model prompt.
  const version = await execAgy(['--version'], 5_000);
  if (version.error?.code === 'ENOENT') return { status: 'missing' };
  if (version.error) return { status: version.error.killed ? 'timeout' : 'failed' };
  if (!supportedVersion(version.stdout)) return { status: 'unsupported' };

  const { error, stdout, stderr } = await execAgy(['usage', '--json'], 15_000);
  if (error?.code === 'ENOENT') return { status: 'missing' };
  if (error?.killed) return { status: 'timeout' };
  if (error) return { status: signedOut.test(stderr) || signedOut.test(stdout) ? 'signed-out' : 'failed' };
  let result: Record<string, unknown> | undefined;
  try { result = record(JSON.parse(stdout)); } catch { return { status: 'failed' }; }
  if (result?.status !== 'SUCCESS') {
    const needsLogin = [result?.error, result?.response].some(value => typeof value === 'string' && signedOut.test(value));
    return { status: needsLogin ? 'signed-out' : 'failed' };
  }
  const command = record(result.command);
  const groups = record(command?.data)?.groups;
  if (command?.name !== 'usage' || !Array.isArray(groups)) return { status: 'failed' };
  const parsedGroups = groups.flatMap(value => parseGroup(value) ?? []);
  return parsedGroups.length ? { status: 'ok', checkedAt: Date.now(), groups: parsedGroups } : { status: 'empty' };
}

let pending: Promise<AgyUsageResult> | undefined;
export function loadAgyUsage(): Promise<AgyUsageResult> {
  // Deduplicate overlapping requests across windows without caching account data.
  return pending ??= queryUsage()
    .catch(() => ({ status: 'failed' as const }))
    .finally(() => { pending = undefined; });
}
