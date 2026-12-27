// Assemble the agent prompt from capsule materials.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Capsule } from './capsule.js';

async function readIfExists(path: string, limitBytes = 64 * 1024): Promise<string | undefined> {
  try {
    const buffer = await readFile(path);
    return buffer.subarray(0, limitBytes).toString('utf8');
  } catch {
    return undefined;
  }
}

export async function buildPrompt(capsule: Capsule) {
  const pkg = capsule.packageDir;
  const parts: string[] = [`AutoWonder workitem ID: ${capsule.manifest.workitemId}. Dispatch ID: ${capsule.manifest.dispatchId}. Use the workitem ID for workitem tools and filenames, not the dispatch or step ID.`];

  // 1. Identity.
  const identityRaw = await readIfExists(join(pkg, 'identity.json'));
  const identity = identityRaw ? safeJson(identityRaw) : undefined;
  parts.push(
    identity
      ? `You are ${identity.roleName ?? 'a developer'} (role: ${identity.roleCode ?? 'developer'}), a digital worker on the AutoWonder platform.\n${identity.agentMd ?? identity.responsibilities ?? identity.businessBackground ?? ''}`
      : 'You are a digital worker on the AutoWonder platform executing one SDLC step.',
  );

  // 2. Current SDLC step.
  const sdlcRaw = await readIfExists(join(pkg, 'sdlc.json'));
  const sdlc = sdlcRaw ? safeJson(sdlcRaw) : undefined;
  const steps = Array.isArray(sdlc?.steps) ? sdlc.steps : [];
  const stepId = sdlc?.currentStepId ?? capsule.manifest.sdlcStepId;
  const currentStep = stepId == null ? steps[0] : steps.find(s => String(s.id) === String(stepId));
  if (sdlcRaw && (!sdlc || (stepId != null && !currentStep))) {
    throw new Error('Invalid SDLC snapshot or missing current step');
  }
  if (currentStep) {
    const checklist = currentStep.checklist ?? currentStep.checklistJson;
    parts.push([
      '## Your task for THIS step',
      `Step: ${currentStep.name ?? currentStep.kind ?? 'implement'} (step ID: ${currentStep.id})`,
      currentStep.instruction ?? currentStep.instructionMd,
      checklist && `Checklist: ${typeof checklist === 'string' ? checklist : JSON.stringify(checklist)}`,
      currentStep.gatePolicy && `Gate: ${JSON.stringify(currentStep.gatePolicy)}`,
      sdlc?.outputContract && `Workflow output contract: ${JSON.stringify(sdlc.outputContract)}`,
      'Never infer approval from a previous attempt or a successful precheck. If confirmation is required and missing, stop at the gate, state the question and hand off to the responsible human. Do not route to another agent until the gate is satisfied.',
    ].filter(Boolean).join('\n'));
  }

  // 3. Workitem body + comments.
  const workitem = await readIfExists(join(pkg, 'workitem.md'));
  if (workitem) parts.push(`## Workitem #${capsule.manifest.workitemId}\n${workitem}`);
  const interaction = await readIfExists(join(pkg, 'interaction-context.md'));
  if (interaction) parts.push(`## Current interaction\n${interaction}`);
  const comments = await readIfExists(join(pkg, 'comments.md')) ?? await readIfExists(join(pkg, 'context/comments-index.md'));
  if (comments) parts.push(`## Comments\n${comments}`);

  // 4. Memory (bounded).
  const memoryDir = join(pkg, 'memory');
  const memoryFiles = (await readdir(memoryDir).catch(() => []))
    .filter((f) => f.endsWith('.md'))
    .sort()
    .slice(0, 50);
  if (memoryFiles.length > 0) {
    const chunks: string[] = [];
    for (const file of memoryFiles) {
      const text = await readIfExists(join(memoryDir, file), 16 * 1024);
      if (text) chunks.push(`### ${file}\n${text}`);
    }
    if (chunks.length > 0) parts.push(`## Relevant memory\n${chunks.join('\n\n')}`);
  }

  // 5. Teammate conclusions (previous rounds).
  const teammatesDir = join(pkg, 'teammates');
  const teammateDirs = await readdir(teammatesDir, { withFileTypes: true }).catch(() => []);
  const conclusions: string[] = [];
  for (const entry of teammateDirs) {
    if (!entry.isDirectory()) continue;
    const text = await readIfExists(join(teammatesDir, entry.name, 'conclusion.md'), 16 * 1024);
    if (text) conclusions.push(`### ${entry.name}\n${text}`);
  }
  if (conclusions.length > 0) parts.push(`## Previous rounds (teammates)\n${conclusions.join('\n\n')}`);

  // 6. Roster (for handoff decisions).
  const roster = await readIfExists(join(pkg, 'roster.json'));
  if (roster) parts.push(`## Team roster (for handoff decisions)\n${roster}`);

  // 7. Output contract.
  parts.push(
    `## Output contract\n`
    + `- Work in the current directory; it is your private workspace for this dispatch.\n`
    + `- Write deliverable files into \`${join(capsule.artifactsDir, 'deliverables')}\` — this ABSOLUTE path (create subdirectories as needed). Do not write deliverables anywhere else.\n`
    + `- For a handoff, write \`${join(capsule.artifactsDir, 'handoff-proposal.json')}\` as JSON with nextOwner, toType and summary. For HUMAN use the responsible humanTeammates userId as a string and include the question in summary. For AGENT use the target digitalTeammates roleCode. Use only the supplied roster, never invent an owner.\n`
    + `- When done, reply with a short summary of what you delivered.\n`
    + `- To signal that the WORK failed (process exit code cannot express this), write a file \`${join(capsule.artifactsDir, 'FAILURE')}\` containing the reason.\n`
    + `- You may use the \`autowonder\` MCP tools (memory, workitem context) when helpful.\n`
    + `- The platform's policy for this dispatch: commit/push/network may be disabled — do local work only unless explicitly allowed.`,
  );

  return {
    prompt: parts.join('\n\n---\n\n'),
    step: currentStep ? { stepName: currentStep.name, stepOrder: steps.indexOf(currentStep) + 1 } : {},
  };
}


function safeJson(raw: string): Record<string, unknown> | undefined {
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return undefined; }
}
