export interface ClaudeEngine {
  provider: 'claude';
  mcpConfigPath: string;
}

export function claudeArgs(prompt: string, config: string, model?: string, session?: string): string[] {
  const args = ['-p', prompt, '--mcp-config', config,
    '--allowedTools', 'mcp__autowonder__* Read Write Edit Bash LS Grep Glob',
    '--permission-mode', 'bypassPermissions', '--output-format', 'stream-json', '--verbose'];
  if (session) args.push('--resume', session);
  if (model) args.push('--model', model);
  return args;
}

export class ClaudeTurn {
  completed = true; // legacy custom runners can return plain text and exit 0
  failure?: string;
  text?: string;
  sessionId?: string;

  accept(event: Record<string, unknown>): void {
    if (typeof event.session_id === 'string') this.sessionId ??= event.session_id;
    if (event.type === 'assistant') {
      const message = event.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
      const text = message?.content?.find((part) => part.type === 'text')?.text;
      if (text) this.text = text;
    }
    if (event.type === 'result') {
      if (typeof event.result === 'string') this.text = event.result;
      if (event.is_error === true) {
        const errors = Array.isArray(event.errors) ? event.errors.filter(e => typeof e === 'string').join('; ') : '';
        this.failure = errors || `agent reported error: ${this.text ?? ''}`;
      }
    }
  }
}
