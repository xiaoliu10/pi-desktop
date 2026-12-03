export interface AgyQuotaBucket {
  name: string;
  window: string;
  remainingFraction: number;
  resetAt?: number;
}

export interface AgyQuotaGroup {
  name: string;
  buckets: AgyQuotaBucket[];
}

export type AgyUsageResult =
  | { status: 'ok'; checkedAt: number; groups: AgyQuotaGroup[] }
  | { status: 'missing' | 'unsupported' | 'signed-out' | 'timeout' | 'empty' | 'failed' };
