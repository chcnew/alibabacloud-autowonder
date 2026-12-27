import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { Capsule } from './capsule.js';
import { claudeArgs, ClaudeTurn, type ClaudeEngine } from './providers/claude.js';
import { codexArgs, CodexTurn, type CodexEngine } from './providers/codex.js';

export interface RunnerOptions {
  readonly engine: ClaudeEngine | CodexEngine;
  readonly agentBin: string;
  readonly agentModel: string | undefined;
  readonly timeoutMs: number;
  readonly onProgress: (summary: string) => void;
  readonly resumeSessionId: string | undefined;
  readonly onSessionId: ((sessionId: string) => void) | undefined;
  readonly pauseSignal: AbortSignal | undefined;
}

export interface RunnerResult {
  readonly success: boolean;
  readonly summary: string;
  readonly error: string | undefined;
  readonly sessionId: string | undefined;
  readonly paused: boolean;
}

function commandFor(bin: string, provider: 'claude' | 'codex'): string[] {
  if (!bin || bin === 'default' || bin === 'node::default') {
    const local = join(homedir(), 'project/claude-code-best/claude-code/dist/cli-node.js');
    return provider === 'claude' && existsSync(local) ? ['node', local] : [provider];
  }
  return bin.startsWith('node::') ? ['node', bin.slice(6)] : bin.split(/\s+/);
}

export async function runAgent(capsule: Capsule, prompt: string, options: RunnerOptions): Promise<RunnerResult> {
  await mkdir(capsule.workspaceDir, { recursive: true });
  await mkdir(join(capsule.artifactsDir, 'deliverables'), { recursive: true });
  const { engine, agentModel, resumeSessionId, pauseSignal, onProgress } = options;
  const [command = engine.provider, ...args] = commandFor(options.agentBin, engine.provider);
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  delete env.AWCE_EXECUTOR_TOKEN;
  delete env.AWCE_DISPATCH_MCP_TOKEN;
  let turn: ClaudeTurn | CodexTurn;
  if (engine.provider === 'codex') {
    if (!engine.dispatchToken) throw new Error('Missing dispatch MCP token');
    env.AWCE_DISPATCH_MCP_TOKEN = engine.dispatchToken;
    args.push(...codexArgs(engine.mcpUrl, agentModel, resumeSessionId, engine.reasoningEffort));
    turn = new CodexTurn();
  } else {
    args.push(...claudeArgs(prompt, engine.mcpConfigPath, agentModel, resumeSessionId));
    turn = new ClaudeTurn();
  }
  const redact = (text: string) => engine.provider === 'codex' ? text.replaceAll(engine.dispatchToken, '[REDACTED]') : text;
  const paused = (): RunnerResult => ({ success: false, summary: 'paused by server TASK_PAUSE', error: 'paused', sessionId: turn.sessionId, paused: true });
  if (pauseSignal?.aborted) return paused();
  onProgress(`agent.started provider=${engine.provider} model=${agentModel ?? 'default'}`);
  return new Promise<RunnerResult>((resolve) => {
    // On WSL/Linux the npm CLI may itself spawn a native binary. Stop the entire group.
    const group = process.platform !== 'win32';
    const child = spawn(command, args, { cwd: capsule.root, env, detached: group, stdio: 'pipe' });
    let timedOut = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
      }
    };
    const abort = () => {
      aborted = true;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 5000);
    };
    pauseSignal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; kill('SIGKILL'); }, options.timeoutMs);
    let stderr = '';
    let fallback = '';
    let tail = '';
    let lastProgress = 0;
    let spawnError: string | undefined;
    const consume = (line: string) => {
      let event: unknown;
      try { event = JSON.parse(line); } catch { return; }
      if (!event || typeof event !== 'object') return;
      const previous = turn.sessionId;
      const text = turn.text;
      turn.accept(event as Record<string, unknown>);
      if (!previous && turn.sessionId) options.onSessionId?.(turn.sessionId);
      if (turn.text && turn.text !== text && Date.now() - lastProgress > 5000) {
        lastProgress = Date.now();
        onProgress(`agent.turn ${redact(turn.text).slice(0, 120).replace(/\s+/g, ' ')}`);
      }
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (engine.provider === 'claude' && fallback.length < 2000) fallback += chunk.slice(0, 2000);
      const lines = (tail + chunk).split('\n');
      tail = lines.pop() ?? '';
      for (const line of lines) consume(line);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
    child.on('error', error => { spawnError = error.message; });
    child.stdin.on('error', error => { spawnError ??= error.message; });
    child.stdin.end(engine.provider === 'codex' ? prompt : undefined);
    child.once('close', code => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      pauseSignal?.removeEventListener('abort', abort);
      if (tail) consume(tail);
      if (aborted) return resolve(paused());
      const success = !timedOut && !spawnError && code === 0 && turn.completed && turn.failure === undefined;
      const diagnostic = timedOut ? 'agent timed out' : turn.failure || stderr.trim() || spawnError ||
        (turn instanceof CodexTurn && (turn.lastError || 'Codex ended without turn.completed')) || `agent exited ${code}`;
      const summary = redact(turn.text ?? fallback.trim()).slice(0, 2000);
      onProgress(`agent.finished exit=${code} success=${success}`);
      resolve({ success, summary: summary || (success ? 'agent completed with no output' : 'agent failed'),
        error: success ? undefined : redact(diagnostic).slice(0, 500), sessionId: turn.sessionId, paused: false });
    });
  });
}

/** Read handoff-proposal.json written by the agent, if any. */
export async function readHandoffProposal(capsule: Capsule): Promise<{ to: string; toType: 'AGENT' | 'HUMAN'; nextRole: string; reason: string } | undefined> {
  try {
    const raw = await readFile(join(capsule.artifactsDir, 'handoff-proposal.json'), 'utf8');
    const parsed = JSON.parse(raw) as { nextOwner?: unknown; nextRole?: unknown; summary?: unknown; toType?: unknown };
    const owner = parsed.toType === 'HUMAN' && Number.isSafeInteger(parsed.nextOwner)
      ? String(parsed.nextOwner) : parsed.nextOwner;
    if (typeof owner !== 'string' || !owner.trim()) throw new Error('Invalid handoff nextOwner');
    if (parsed.toType !== undefined && parsed.toType !== 'HUMAN' && parsed.toType !== 'AGENT') throw new Error('Invalid handoff toType');
    return {
      to: owner.trim(),
      toType: parsed.toType === 'HUMAN' ? 'HUMAN' : 'AGENT',
      nextRole: typeof parsed.nextRole === 'string' ? parsed.nextRole : owner.trim(),
      reason: typeof parsed.summary === 'string' ? parsed.summary : '',
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('Invalid or unreadable handoff-proposal.json', { cause: error });
  }
}
