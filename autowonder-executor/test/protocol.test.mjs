import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocketServer } from 'ws';
import { WsClient } from '../dist/ws.js';
import { buildPrompt } from '../dist/prompt.js';
import { readHandoffProposal } from '../dist/runner.js';

test('1.5.x string step IDs, gate policy, feedback and human handoff', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'awce-snapshot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const capsule = { packageDir: dir, artifactsDir: dir, manifest: { workitemId: '10002', dispatchId: '10001' } };
  const steps = [{ id: '10', instruction: 'wrong step' }, { id: '11', name: 'Verify', instruction: 'verify items',
    checklist: ['validate counts'], gatePolicy: {passCriteria: 'wait for confirmation'} }];
  await writeFile(join(dir, 'sdlc.json'), JSON.stringify({ currentStepId: '11', steps, outputContract: { reviewerHandoffRequired: true } }));
  await writeFile(join(dir, 'interaction-context.md'), 'current feedback');
  const {prompt, step} = await buildPrompt(capsule);
  assert.deepEqual(step, {stepName:'Verify', stepOrder:2});
  for (const expected of ['workitem ID: 10002', 'verify items', 'validate counts', 'wait for confirmation', 'reviewerHandoffRequired', 'current feedback']) {
    assert.ok(prompt.includes(expected), expected);
  }
  assert.ok(!prompt.includes('wrong step'));
  await writeFile(join(dir, 'sdlc.json'), JSON.stringify({ currentStepId: '99', steps }));
  await assert.rejects(buildPrompt(capsule), /missing current step/);
  await writeFile(join(dir, 'sdlc.json'), JSON.stringify({ currentStepId: 3, steps: [{id:3, instructionMd:'old-format', checklistJson:'legacy checklist'}] }));
  assert.match((await buildPrompt(capsule)).prompt, /old-format\nChecklist: legacy checklist/);
  assert.equal(await readHandoffProposal(capsule), undefined);
  await writeFile(join(dir, 'handoff-proposal.json'), JSON.stringify({ nextOwner: 23, toType: 'HUMAN', summary: 'Please confirm' }));
  assert.deepEqual(await readHandoffProposal(capsule), {to:'23', toType:'HUMAN', nextRole:'23', reason:'Please confirm'});
  await writeFile(join(dir, 'handoff-proposal.json'), '{');
  await assert.rejects(readHandoffProposal(capsule), /Invalid or unreadable/);
});

async function connect(t, handlers) {
  const server = new WebSocketServer({ host:'127.0.0.1', port:0 });
  await once(server, 'listening');
  const client = new WsClient(`ws://127.0.0.1:${server.address().port}`, { onDispatch() {}, ...handlers }, () => {});
  t.after(() => { client.stop(); for (const socket of server.clients) socket.terminate(); server.close(); });
  client.start();
  const [socket] = await once(server, 'connection');
  const [heartbeat] = await once(socket, 'message');
  assert.equal(JSON.parse(heartbeat).type, 'HEARTBEAT');
  return {server, client, socket};
}

test('authentication rejection is terminal, not a reconnect loop', { timeout:3000 }, async t => {
  const states = [];
  const failed = Promise.withResolvers();
  const {socket} = await connect(t, {onStateChange(state) { states.push(state); if (state === 'auth-failed') failed.resolve(); }});
  socket.close(1008, 'authentication failed');
  await failed.promise;
  assert.deepEqual(states, ['connecting','connected','auth-failed']);
});

test('retryable ACK replays the identical result and embedded handoff; terminal ACK clears it', { timeout:7000 }, async t => {
  const accepted = Promise.withResolvers();
  const {server, client, socket} = await connect(t, {onFrame(f) { if (f.accepted) accepted.resolve(); }});
  const result = {type:'TASK_RESULT', dispatchId:4, resultId:'11111111-2222-4333-8444-555555555555', resultProtocolVersion:2,
    success:true, checkpointSeq:4, checkpointSha256:'sha256:'+'a'.repeat(64), handoff:{to:'23',toType:'HUMAN'}};
  const ack = {type:'TASK_RESULT_ACK', dispatchId:4, resultId:result.resultId};
  client.send(result);
  const [first] = await once(socket,'message');
  socket.send(JSON.stringify({...ack, accepted:false, retryable:true}));
  socket.send(JSON.stringify({...ack, resultId:'stale', accepted:true}));
  socket.close();
  const [next] = await once(server,'connection');
  const frames = [];
  const replay = Promise.withResolvers();
  next.on('message', data => { frames.push(JSON.parse(data)); if (frames.length === 2) replay.resolve(); });
  await replay.promise;
  assert.deepEqual(frames[1], JSON.parse(first));
  next.send(JSON.stringify({...ack, accepted:true, retryable:false}));
  await accepted.promise;
  next.close();
  const [last] = await once(server,'connection');
  const received = [];
  last.on('message', data => received.push(JSON.parse(data).type));
  await once(last, 'message');
  last.ping();
  await once(last, 'pong');
  assert.deepEqual(received, ['HEARTBEAT']);
});
