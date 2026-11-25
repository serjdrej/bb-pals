import type { DryReport, WatchAlert, WatchConfig, WatchErrorCode } from '../rpc.ts';

type Release = { tag: string; url: string };
type Pull = {
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  url: string;
  head: string;
  reviewDecision: string;
  changesRequested: string[];
  failures: string[];
};

export type WatchSample = {
  pulls: Record<string, Pull>;
} & (
  | { release: Release; releases?: never }
  | { release?: Release; releases: Record<string, Release> }
);

export type WatchSnapshot = WatchSample & {
  schemaVersion: 1;
  checkedAt: string;
  lastAlertAt: string | null;
};

type FileContents = string | Uint8Array | null;
type Read = () => FileContents | Promise<FileContents>;

export interface DryRunDependencies {
  /** Return null for an absent file, or throw for any other read error. */
  readConfig: Read;
  readSnapshot: Read;
  /** Return gh stdout. Honor cancellation and reject process timeouts with code ETIMEDOUT. */
  runGh: (args: string[], options: { signal: AbortSignal; timeoutMs: number }) => string | Promise<string>;
}

export type DryRunError = {
  version: 1;
  mode: 'dry-run';
  ok: false;
  code: Extract<WatchErrorCode, 'INVALID_CONFIG' | 'INVALID_SNAPSHOT' | 'GITHUB' | 'TIMEOUT' | 'INTERNAL'>;
  message: string;
};

export function parseWatchConfig(contents: FileContents): WatchConfig;
export function evaluateAlerts(previous: WatchSample | null, current: WatchSample): WatchAlert[];
export function findAlerts(previous: WatchSample, current: WatchSample): string[];
export function evaluateDryRun(
  dependencies: DryRunDependencies,
  options?: { signal?: AbortSignal; timeoutMs?: number; now?: () => Date },
): Promise<DryReport | DryRunError>;
