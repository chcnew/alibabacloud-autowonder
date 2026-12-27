#!/usr/bin/env node
// awce — AutoWonder community-edition executor with Claude Code or Codex.
// Full pipeline: DISPATCH → ACK → capsule → prompt → agent → artifacts → RESULT (+HANDOFF).

import { authenticatedWsUrl, httpBase, loadConfig, type AwceConfig } from './config.js';
import type { Capsule } from './capsule.js';
import { buildCapsule, writeMcpConfig } from './capsule.js';
import { buildPrompt } from './prompt.js';
import { nativeSession } from './providers/codex.js';
import { readHandoffProposal, runAgent } from './runner.js';
import { uploadArtifacts } from './artifacts.js';
import { downloadCheckpoint, uploadCheckpoint } from './checkpoint.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { WsClient } from './ws.js';
import type { TaskDispatchFrame } from './frames.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Log = (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;

function makeLogger(threshold: 'debug' | 'info' | 'warn' | 'error'): Log {
  return (level, message) => {
    if (LEVELS[level] >= LEVELS[threshold]) {
      const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
      (level === 'error' ? console.error : console.log)(line);
    }
  };
}

const AWCE_VERSION = '0.3.2';

/** Dispatches already seen in this process — protocol requires idempotency by dispatchId. */
const seenDispatches = new Set<number>();

/** Inventory state reported via HEARTBEAT (dispatch_inventory_v1). */
const runningDispatches = new Set<number>();
const pauseControllers = new Map<number, AbortController>();
const ownedDispatches = new Set<number>();

async function handleDispatch(client: WsClient, config: AwceConfig, frame: TaskDispatchFrame, log: Log): Promise<void> {
  if (seenDispatches.has(frame.dispatchId)) {
    log('warn', `duplicate TASK_DISPATCH ${frame.dispatchId} ignored (idempotent)`);
    return;
  }
  seenDispatches.add(frame.dispatchId);
  ownedDispatches.add(frame.dispatchId);
  // Concurrency pool: the scheduler respects the maxConcurrentDispatches we
  // declare in heartbeats; anything beyond it is best-effort (never dropped).
  const busy = runningDispatches.size;
  if (busy >= config.maxConcurrent) {
    log('warn', `dispatch ${frame.dispatchId} exceeds declared capacity ${config.maxConcurrent} (running=${busy}); processing best-effort`);
  }
  runningDispatches.add(frame.dispatchId);

  const stage = (name: string) => log('info', `[d${frame.dispatchId}] ${name}`);
  const provider = config.provider === 'codex' ? 'codex' : 'claude-code';
  let seq = 0;
  let step: { stepName?: string; stepOrder?: number } = {};
  let engineSession: string | undefined;
  const progress = (eventType: string, message: string) => client.send({
    type: 'TASK_PROGRESS', dispatchId: frame.dispatchId, stepId: frame.sdlcStepId, ...step,
    eventType, message, resultSummary: message, eventId: randomUUID(), seq: ++seq, eventTime: Date.now(),
    provider, runtimeId: 'awce', ...(engineSession && { sessionId: engineSession }),
  });

  try {
    stage(`dispatch received workitem=${frame.workitemId} attempt=${frame.attempt} policy(commit=${frame.allowCommit},push=${frame.allowPush},net=${frame.allowNetwork})`);
    client.send({ type: 'TASK_ACK', dispatchId: frame.dispatchId });

    const capsule = await buildCapsule(frame, config.workspaceRoot, stage, httpBase(config), config.executorToken);
    const engine = config.provider === 'codex'
      ? { provider: config.provider, mcpUrl: `${httpBase(config)}/api/mcp`, dispatchToken: frame.dispatchMcpToken, reasoningEffort: config.reasoningEffort }
      : { provider: config.provider, mcpConfigPath: await writeMcpConfig(capsule, httpBase(config), frame.dispatchMcpToken) };

    // Resume context: a recovery dispatch carries the dead attempt's checkpoint
    // as FLAT wire fields (resumeCheckpointUrl/…, per TaskDispatchFrame.java).
    let resumeNote = '';
    if (frame.resumeCheckpointRequired && (!frame.resumeCheckpointUrl || !frame.resumeCheckpointSha256)) {
      throw new Error('Required resume checkpoint is missing its URL or digest');
    }
    if (frame.resumeCheckpointUrl) {
      try {
        const blob = await downloadCheckpoint(frame.resumeCheckpointUrl, frame.resumeCheckpointSha256);
        resumeNote = `\n\n---\n\n## Resume context (attempt ${frame.attempt}, mode=${frame.resumeMode ?? '?'}, restored from checkpoint seq ${frame.resumeCheckpointSeq ?? '?'} of dispatch ${frame.resumeFromDispatchId ?? frame.dispatchId})\n${blob.toString('utf8').slice(0, 4000)}`;
        stage(`resumed from checkpoint seq=${frame.resumeCheckpointSeq} source=d${frame.resumeFromDispatchId ?? '?'} (${blob.length}B)`);
      } catch (error) {
        if (frame.resumeCheckpointRequired) throw error;
        stage('optional resume checkpoint unavailable, starting fresh');
      }
    } else if (frame.attempt > 1) {
      stage('retry attempt without resume checkpoint; starting fresh');
    }

    // Stable session workspace: retries of the same step run the engine from the
    // SAME cwd so a native --resume finds the dead attempt's conversation.
    const sessionRoot = frame.resumeSessionBehavior === 'FORK' ? capsule.root : capsule.sessionDir;
    const sessionArtifacts = join(sessionRoot, 'artifacts');
    await rm(sessionArtifacts, { recursive: true, force: true });
    const sessionCapsule: Capsule = { ...capsule, root: sessionRoot, workspaceDir: join(sessionRoot, 'workspace'), artifactsDir: sessionArtifacts };

    const context = await buildPrompt(sessionCapsule);
    step = context.step;
    progress('step.started', step.stepName ?? `Step ${frame.sdlcStepId}`);
    const prompt = `${context.prompt}\n\n---\n\n## Execution metadata\n- Current attempt: ${frame.attempt}${resumeNote}`;
    stage(`prompt assembled (${prompt.length} chars)`);

    // RECOVERY checkpoint #1: context assembled — a crash beyond this point can resume cheaply.
    const runId = `awce-d${frame.dispatchId}-a${frame.attempt}`;
    let nextSeq = 1;
    await uploadCheckpoint(frame, httpBase(config), config.executorToken, {
      seq: nextSeq++, provider, providerSessionId: runId, runtimeId: 'awce',
      activeStepId: String(frame.sdlcStepId),
      state: { phase: 'context-ready', attempt: frame.attempt, promptChars: prompt.length, resumed: Boolean(resumeNote) },
    }).then((r) => stage(`recovery checkpoint seq=${r.checkpointSeq} (${r.sizeBytes}B)`));

    const pauseController = new AbortController();
    pauseControllers.set(frame.dispatchId, pauseController);
    let sessionCheckpoint = Promise.resolve();
    const runOnce = (resumeSessionId: string | undefined) => runAgent(sessionCapsule, prompt, {
      agentBin: config.agentBin,
      agentModel: config.agentModel,
      engine,
      timeoutMs: 30 * 60 * 1000,
      onProgress: message => {
        if (message.startsWith('agent.turn ')) progress('agent.message', message.slice('agent.turn '.length));
        else progress(message.split(' ')[0] || 'agent.progress', message);
      },
      resumeSessionId,
      pauseSignal: pauseController.signal,
      onSessionId: (sessionId) => {
        engineSession = sessionId;
        progress('session.started', provider);
        // Persist the REAL engine session id immediately: a crash past this
        // point lets recovery chain --resume onto this very conversation.
        sessionCheckpoint = uploadCheckpoint(frame, httpBase(config), config.executorToken, {
          seq: nextSeq++, provider, providerSessionId: sessionId, runtimeId: 'awce',
          activeStepId: String(frame.sdlcStepId),
          state: { phase: 'agent-started', attempt: frame.attempt, engineSession: sessionId },
        }).then((r) => stage(`engine session pinned (checkpoint seq=${r.checkpointSeq})`))
          .catch(() => stage('session checkpoint unavailable; continuing with the next checkpoint'));
      },
    });

    // Native --resume first; some engines (e.g. custom builds) never persist
    // headless conversations, so a fast resume failure falls back to a fresh
    // session — continuity then comes from the injected checkpoint text.
    const resumeId = nativeSession(frame, config.provider);
    let result = await runOnce(resumeId);
    await sessionCheckpoint;
    const missingSession = /(?:session|thread|conversation|rollout).*?(?:not found|does not exist)|no (?:saved )?(?:session|thread|conversation|rollout) (?:found|with)/i;
    if (resumeId && !result.sessionId && !result.success && !result.paused && missingSession.test(result.error ?? '')) {
      stage('native session missing; retrying fresh with checkpoint context');
      result = await runOnce(undefined);
      await sessionCheckpoint;
    }
    if (result.paused) {
      // TASK_PAUSE satisfied: pin a final checkpoint and reply TASK_PAUSED with
      // its receipt; the server keeps the dispatch PAUSED for later resume.
      const pausedCkpt = await uploadCheckpoint(frame, httpBase(config), config.executorToken, {
        seq: nextSeq++, provider, providerSessionId: result.sessionId ?? runId, runtimeId: 'awce',
        activeStepId: String(frame.sdlcStepId),
        state: { phase: 'paused', attempt: frame.attempt, reason: 'TASK_PAUSE' },
      });
      stage(`paused: checkpoint seq=${pausedCkpt.checkpointSeq} pinned`);
      client.send({ type: 'TASK_PAUSED', dispatchId: frame.dispatchId, checkpointSeq: pausedCkpt.checkpointSeq, checkpointSha256: pausedCkpt.sha256 });
      ownedDispatches.delete(frame.dispatchId);
      return;
    }

    // Agent-controlled failure signal: writing artifacts/FAILURE marks the step failed
    // (headless exit codes alone cannot express "the WORK failed, not the process").
    const failureMarker = join(sessionCapsule.artifactsDir, 'FAILURE');
    let agentSuccess = result.success;
    let failureReason = result.error;
    if (existsSync(failureMarker)) {
      agentSuccess = false;
      failureReason = (await readFile(failureMarker, 'utf8').catch(() => '')).trim().slice(0, 300) || 'agent signaled FAILURE';
      stage(`agent signaled FAILURE: ${failureReason}`);
    }
    stage(`agent done success=${agentSuccess}`);
    progress(agentSuccess ? 'session.completed' : 'session.failed', result.summary);

    // RECOVERY checkpoint #2: agent finished — captures the expensive part of the run.
    await uploadCheckpoint(frame, httpBase(config), config.executorToken, {
      seq: nextSeq++, provider, providerSessionId: result.sessionId ?? runId, runtimeId: 'awce',
      activeStepId: String(frame.sdlcStepId),
      state: { phase: 'agent-done', attempt: frame.attempt, success: agentSuccess, summary: result.summary.slice(0, 400) },
    }).then((r) => stage(`recovery checkpoint seq=${r.checkpointSeq} (${r.sizeBytes}B)`));

    // Tolerate agents that drop the artifacts/ prefix (observed with real LLMs):
    // move a stray <sessionRoot>/deliverables into artifacts/ before upload.
    const strayDeliverables = join(sessionRoot, 'deliverables');
    if (existsSync(strayDeliverables)) {
      await rm(join(sessionArtifacts, 'deliverables'), { recursive: true, force: true }).catch(() => {});
      await rename(strayDeliverables, join(sessionArtifacts, 'deliverables')).then(
        () => stage('relocated stray deliverables/ into artifacts/'),
        () => {},
      );
    }
    const upload = await uploadArtifacts(frame, httpBase(config), config.executorToken, sessionCapsule.artifactsDir, (m) => stage(`artifacts: ${m}`));

    // V2 stores the handoff with the result decision; never send a second routing request.
    const handoff = agentSuccess && upload.ok ? await readHandoffProposal(sessionCapsule) : undefined;
    if (handoff) stage(`handoff proposal: ${handoff.toType}`);

    // V2 result with COMPLETION checkpoint: durable identity + idempotent replay.
    const resultId = randomUUID();
    const success = agentSuccess && upload.ok;
    const completion = await uploadCheckpoint(frame, httpBase(config), config.executorToken, {
      seq: nextSeq++, provider, providerSessionId: result.sessionId ?? runId, runtimeId: 'awce',
      activeStepId: String(frame.sdlcStepId), purpose: 'COMPLETION', resultId,
      state: { phase: 'completed', attempt: frame.attempt, success, artifactsAccepted: upload.receipts.filter((r) => r.status === 'ACCEPTED').length },
    });
    stage(`completion checkpoint seq=${completion.checkpointSeq} resultId=${resultId}`);
    const terminalEvent = !success ? 'step.failed' : handoff?.toType === 'HUMAN' ? 'step.waiting' : 'step.completed';
    progress(terminalEvent, success ? handoff?.reason || result.summary : failureReason || 'Step failed');

    client.send({
      type: 'TASK_RESULT',
      dispatchId: frame.dispatchId,
      resultId,
      resultProtocolVersion: 2,
      ...(handoff && { handoff }),
      checkpointSeq: completion.checkpointSeq,
      checkpointSha256: completion.sha256,
      success,
      resultSummary: `${result.summary}\n[awce] artifacts: ${upload.receipts.filter((r) => r.status === 'ACCEPTED').length} accepted`,
      ...(!success && { error: failureReason ?? (upload.ok ? 'agent step failed' : `artifact upload failed (HTTP ${upload.httpStatus})`) }),
    });
    stage('result sent');
  } catch (error) {
    log('error', `[d${frame.dispatchId}] pipeline failed: ${(error as Error).message}`);
    client.send({
      type: 'TASK_RESULT',
      dispatchId: frame.dispatchId,
      success: false,
      resultSummary: 'awce pipeline error',
      error: (error as Error).message.slice(0, 500),
    });
  } finally {
    runningDispatches.delete(frame.dispatchId);
    pauseControllers.delete(frame.dispatchId);
  }
}

function main(): void {
  const config = loadConfig();
  const log = makeLogger(config.logLevel);
  log('info', `awce starting executor=${config.executorId} ws=${config.wsUrl} provider=${config.provider}${config.agentModel ? ` model=${config.agentModel}` : ''}`);

  const client = new WsClient(
    authenticatedWsUrl(config),
    {
      onDispatch: (frame) => { void handleDispatch(client, config, frame, log); },
      onFrame: (frame) => {
        if (frame.type === 'TASK_PAUSE') {
          const controller = pauseControllers.get(frame.dispatchId);
          if (controller) {
            log('info', `[d${frame.dispatchId}] TASK_PAUSE received: aborting engine`);
            controller.abort();
          } else {
            log('warn', `[d${frame.dispatchId}] TASK_PAUSE for a dispatch not running here`);
            client.send({ type: 'TASK_PAUSE_FAILED', dispatchId: frame.dispatchId, error: 'dispatch not running on this executor' });
          }
          return;
        }
        if (frame.type === 'TASK_HANDOFF_RESULT') {
          log('info', `handoff result d${frame.dispatchId}: status=${frame.status ?? '?'}`
            + `${frame.downstreamDispatchId ? ` downstream=d${frame.downstreamDispatchId}` : ''}`
            + `${frame.reasonCode ? ` reason=${frame.reasonCode}` : ''}${frame.message ? ` (${frame.message})` : ''}`);
        } else if (frame.type === 'TASK_RESULT_ACK') {
          if (!frame.retryable && typeof frame.accepted === 'boolean') ownedDispatches.delete(frame.dispatchId);
          log(frame.accepted ? 'info' : 'warn', `result ack d${frame.dispatchId}: accepted=${frame.accepted ?? '?'} retryable=${frame.retryable ?? false} reason=${frame.reasonCode ?? '-'}`);
        }
      },
      onStateChange: (state) => {
        if (state === 'auth-failed') process.exitCode = 1;
        else log('info', `executor ${state}`);
      },
      // dispatch_inventory_v1: report capacity + running/owned dispatch ids so the
      // server renews active leases (renewActiveLeases) instead of reclaiming
      // long-running steps as dead.
      getInventory: () => ({
        maxConcurrentDispatches: config.maxConcurrent,
        dispatchInventoryReady: true,
        runningDispatchIds: [...runningDispatches],
        ownedDispatchIds: [...ownedDispatches].slice(-1000), // newest 1000, server cap
        runningConversationTurnIds: [],
      }),
      getVersion: () => AWCE_VERSION,
      getModel: () => config.agentModel ?? 'default',
    },
    (level, message) => log(level, message),
  );

  const shutdown = (signal: string) => {
    log('info', `received ${signal}, shutting down`);
    client.stop();
    for (const controller of pauseControllers.values()) controller.abort();
    if (!pauseControllers.size) process.exit(0);
    setTimeout(() => process.exit(0), 5500).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  client.start();
}

(async () => main())().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[awce] startup failed: ${message}`);
  if (message.includes('environment variable')) {
    console.error(`[awce] quick start:
  AWCE_WS_URL=ws://127.0.0.1:7001/ws/executor \
  AWCE_EXECUTOR_ID=<id> AWCE_EXECUTOR_TOKEN=<exec_...> \
  AWCE_WORKSPACE_ROOT=/tmp/awce-runs npx autowonder-claude-executor
See README.md for the full variable list.`);
  }
  process.exit(1);
});
