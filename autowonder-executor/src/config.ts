// Environment-driven daemon configuration.

export type Provider = 'claude' | 'codex';

export interface AwceConfig {
  readonly provider: Provider;
  readonly wsUrl: string;
  readonly executorId: string;
  readonly executorToken: string;
  readonly agentBin: string;
  readonly agentModel: string | undefined;
  readonly reasoningEffort: string | undefined;
  readonly workspaceRoot: string;
  readonly maxConcurrent: number;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
}

function required(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AwceConfig {
  const previous = process.env;
  process.env = env as NodeJS.ProcessEnv;
  try {
    const logLevel = optional('AWCE_LOG_LEVEL');
    const provider = optional('AWCE_PROVIDER') ?? 'claude';
    if (provider !== 'claude' && provider !== 'codex') {
      throw new Error('AWCE_PROVIDER must be claude or codex');
    }
    return {
      wsUrl: required('AWCE_WS_URL').replace(/\/+$/, ''),
      executorId: required('AWCE_EXECUTOR_ID'),
      executorToken: required('AWCE_EXECUTOR_TOKEN'),
      provider,
      agentBin: optional('AWCE_AGENT_BIN') ?? (provider === 'codex' ? 'codex' : 'node::default'),
      agentModel: optional('AWCE_AGENT_MODEL'),
      reasoningEffort: optional('AWCE_REASONING_EFFORT'),
      workspaceRoot: optional('AWCE_WORKSPACE_ROOT') ?? `${process.env.HOME ?? '.'}/.awce/capsules`,
      maxConcurrent: clampMaxConcurrent(optional('AWCE_MAX_CONCURRENT')),
      logLevel: logLevel === 'debug' || logLevel === 'warn' || logLevel === 'error' ? logLevel : 'info',
    };
  } finally {
    process.env = previous;
  }
}

/** Declared inventory capacity, 1..50 (server closes the session outside the range). */
function clampMaxConcurrent(raw: string | undefined): number {
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) return 1; // MVP executes one dispatch at a time
  return Math.min(50, Math.max(1, parsed));
}

/** WS endpoint with auth query params (token travels in the URL per protocol §3). */
export function authenticatedWsUrl(config: AwceConfig): string {
  return `${config.wsUrl}?executorId=${encodeURIComponent(config.executorId)}&token=${encodeURIComponent(config.executorToken)}`;
}

/** HTTP base derived from the WS URL, for frame-provided relative paths. */
export function httpBase(config: AwceConfig): string {
  return config.wsUrl
    .replace(/^ws:/, 'http:')
    .replace(/^wss:/, 'https:')
    .replace(/\/ws\/executor$/, '');
}
