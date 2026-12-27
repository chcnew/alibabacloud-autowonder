import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WebSocketServer } from 'ws';

// Exercise the compiled daemon against the Community 1.5.x wire shape, with no real account or model.
test('dispatch → progress → artifacts → V2 human handoff, fail closed on missing receipts', { timeout: 12000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'awce-dispatch-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root,'manifest.json'), JSON.stringify({schemaVersion:'autoWonder.taskPackage.v1',workitemId:'42',dispatchId:'17',sdlcStepId:'5'}));
  await writeFile(join(root,'sdlc.json'), JSON.stringify({currentStepId:'5',steps:[{id:'4'}, {id:'5',name:'Review',instruction:'Inspect the report',gatePolicy:{passCriteria:'Explicit confirmation'}}]}));
  execFileSync('python3',['-m','zipfile','-c','task.zip','manifest.json','sdlc.json'],{cwd:root});
  const zip = await readFile(join(root,'task.zip'));
  const agent = join(root,'agent.mjs');
  await writeFile(agent, `
    import {readFileSync,writeFileSync} from 'node:fs';
    const text = readFileSync(0,'utf8');
    if (!text.includes('workitem ID: 42') || !text.includes('Inspect the report') || !text.includes('Explicit confirmation')) process.exit(2);
    console.log(JSON.stringify({type:'thread.started',thread_id:'11111111-1111-4111-8111-111111111111'}));
    writeFileSync('artifacts/deliverables/report.md','Checked');
    writeFileSync('artifacts/handoff-proposal.json', JSON.stringify({nextOwner:'23',toType:'HUMAN',summary:'Please confirm'}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Please confirm'}}));
    console.log(JSON.stringify({type:'turn.completed'}));
  `);
  let completion;
  let badReceipt = false;
  const server = createServer(async (req,res) => {
    const url = new URL(req.url, 'http://localhost');
    let body = '';
    for await (const chunk of req) body += chunk;
    if (url.pathname === '/package') return res.end(zip);
    if (url.pathname === '/artifacts') {
      const files = [...body.matchAll(/filename="([^"]+)"/g)].map((match,index) => ({index,path:match[1],status:'ACCEPTED'}));
      return res.end(JSON.stringify({files:badReceipt ? [] : files}));
    }
    if (url.pathname === '/checkpoint') {
      const params = url.searchParams;
      if (params.get('purpose') === 'COMPLETION') completion = params;
      return res.end(JSON.stringify({checkpointSeq:Number(params.get('checkpointSeq')),sha256:'sha256:'+'a'.repeat(64)}));
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({server});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base = `127.0.0.1:${server.address().port}`;
  const child = spawn(process.execPath,['dist/main.js'],{env:{PATH:process.env.PATH, HOME:root, AWCE_PROVIDER:'codex',
    AWCE_EXECUTOR_ID:'7', AWCE_EXECUTOR_TOKEN:'fixture', AWCE_AGENT_BIN:`node::${agent}`, AWCE_WS_URL:`ws://${base}/ws/executor`},stdio:'ignore'});
  t.after(() => {child.kill(); for (const ws of wss.clients) ws.terminate(); wss.close(); server.close();});
  const [socket] = await once(wss,'connection');
  const frames = [];
  socket.on('message', data => frames.push(JSON.parse(data)));
  const dispatch = async dispatchId => {
    const done = Promise.withResolvers();
    const listener = data => {
      const f = JSON.parse(data);
      if (f.type === 'TASK_RESULT') done.resolve(f);
    };
    socket.on('message', listener);
    socket.send(JSON.stringify({type:'TASK_DISPATCH',tenantId:1,workitemId:42,sdlcStepId:5,dispatchId,attempt:1,
      downloadUrl:`http://${base}/package`,size:zip.length,md5:createHash('md5').update(zip).digest('hex'),
      checkpointUploadPath:'/checkpoint',artifactUploadPath:'/artifacts',dispatchMcpToken:'fixture-dispatch'}));
    const result = await done.promise;
    socket.off('message', listener);
    socket.send(JSON.stringify({type:'TASK_RESULT_ACK',dispatchId,resultId:result.resultId,accepted:true,retryable:false}));
    return result;
  };
  const result = await dispatch(17);
  assert.equal(result.success,true,result.error);
  assert.equal(result.resultProtocolVersion,2);
  assert.equal(result.resultId,completion.get('resultId'));
  assert.equal(result.checkpointSeq,Number(completion.get('checkpointSeq')));
  assert.equal(completion.get('provider'),'codex');
  assert.equal(result.handoff.toType,'HUMAN');
  assert.equal(result.handoff.to,'23');
  assert.match(result.resultSummary,/2 accepted/);
  const events = frames.filter(f=>f.type==='TASK_PROGRESS');
  assert.equal(events[0].eventType,'step.started');
  assert.equal(events[0].stepOrder,2);
  assert.equal(events[0].stepName,'Review');
  assert.equal(events.at(-1).eventType,'step.waiting');
  assert.ok(events.some(f=>f.eventType==='agent.message' && f.message==='Please confirm'));
  assert.equal(new Set(events.map(f=>f.eventId)).size, events.length);
  badReceipt = true;
  const failure = await dispatch(18);
  assert.equal(failure.success,false);
  assert.match(failure.error,/artifact receipts/);
  assert.equal(failure.handoff,undefined);
  assert.ok(!frames.some(f=>f.type==='TASK_HANDOFF'));
});
