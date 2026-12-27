import type { TaskDispatchFrame } from '../frames.js';
import type { Provider } from '../config.js';

export interface CodexEngine {
  provider: 'codex';
  mcpUrl: string;
  dispatchToken: string;
  reasoningEffort?: string | undefined;
}

export function nativeSession(frame: TaskDispatchFrame, provider: Provider): string | undefined {
  const id = frame.resumeSessionId;
  if (!id || id.startsWith('awce-d') || ['FRESH', 'FORK'].includes(frame.resumeSessionBehavior ?? '') || frame.resumeMode === 'DEGRADED_CONTINUOUS') return;
  if (frame.resumeProvider && frame.resumeProvider !== provider && !(provider === 'claude' && frame.resumeProvider === 'claude-code')) return;
  if (provider === 'codex' && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return;
  return id;
}

export function codexArgs(url: string, model?: string, session?: string, effort?: string): string[] {
  // Keep exec-level flags before the resume subcommand. Pass the prompt on stdin.
  const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write',
    '-c', `mcp_servers.autowonder.url=${JSON.stringify(url)}`,
    '-c', 'mcp_servers.autowonder.bearer_token_env_var="AWCE_DISPATCH_MCP_TOKEN"',
    '-c', 'shell_environment_policy.exclude=["AWCE_DISPATCH_MCP_TOKEN"]'];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (session) args.push('resume', session);
  return [...args, '-'];
}

/** Only a terminal turn event indicates success. Do not relay raw tool output. */
export class CodexTurn {
  completed = false;
  failure?: string;
  lastError?: string;
  text?: string;
  sessionId?: string;

  accept(event: Record<string, unknown>): void {
    switch (event.type) {
      case 'thread.started':
        if (typeof event.thread_id === 'string') this.sessionId ??= event.thread_id;
        break;
      case 'item.completed': {
        const item = event.item as { type?: string; text?: string } | undefined;
        if (item?.type === 'agent_message' && typeof item.text === 'string') this.text = item.text;
        break;
      }
      case 'error': // connection retries can emit errors before a successful turn
        if (typeof event.message === 'string') this.lastError = event.message;
        break;
      case 'turn.failed': {
        const error = event.error as { message?: string } | undefined;
        this.failure = typeof error?.message === 'string' ? error.message : this.lastError ?? 'Codex turn failed';
        break;
      }
      case 'turn.completed':
        this.completed = true;
        break;
    }
  }
}
