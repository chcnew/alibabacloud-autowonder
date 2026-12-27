import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, httpBase } from '../dist/config.js';
import { nativeSession } from '../dist/providers/codex.js';
import { runAgent } from '../dist/runner.js';

const id = '01911111-2222-7333-8444-555555555555';
const env = {AWCE_WS_URL:'ws://127.0.0.1:7001/ws/executor', AWCE_EXECUTOR_ID:'1', AWCE_EXECUTOR_TOKEN:'fake'};

test('default Claude, explicit Codex, only resume compatible sessions', () => {
  assert.equal(loadConfig(env).provider, 'claude');
  const config = loadConfig({...env, AWCE_PROVIDER:'codex'});
  assert.equal(config.agentBin, 'codex');
  assert.equal(httpBase(config), 'http://127.0.0.1:7001');
  assert.throws(() => loadConfig({...env, AWCE_PROVIDER:'unknown'}), /AWCE_PROVIDER/);
  const frame = {resumeSessionId:id, resumeProvider:'codex'};
  assert.equal(nativeSession(frame, 'codex'), id);
  for (const overrides of [{resumeProvider:'claude-code'}, {resumeSessionId:'--last'}, {resumeSessionBehavior:'FORK'}, {resumeSessionBehavior:'FRESH'}, {resumeMode:'DEGRADED_CONTINUOUS'}]) {
    assert.equal(nativeSession({...frame, ...overrides}, 'codex'), undefined);
  }
});

test('Codex stdin, scoped MCP, resume, failure, cancellation and Claude fallback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'awce-test-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const capsule = {root, workspaceDir:join(root,'workspace'), artifactsDir:join(root,'artifacts')};
  const cli = join(root, 'fake.mjs');
  await writeFile(cli, `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const send = x => console.log(JSON.stringify(x));
    if (args[0] === '-p') {
      assert(args.includes('--mcp-config'));
      send({type:'result', result:'claude OK', session_id:'old'});
    } else {
      assert.equal(args[0], 'exec');
      assert.equal(args[args.indexOf('--effort')+1], 'high');
      assert.equal(args[args.indexOf('--model')+1], 'test-model');
      assert(args.includes('--json') && args.includes('workspace-write'));
      assert(!args.includes('--permission-mode') && !args.includes('--mcp-config'));
      assert(args.includes('mcp_servers.autowonder.url="http://localhost/api/mcp"'));
      assert(args.includes('mcp_servers.autowonder.bearer_token_env_var="AWCE_DISPATCH_MCP_TOKEN"'));
      assert(!args.join(' ').includes('dispatch-test-secret'));
      assert.equal(process.env.AWCE_EXECUTOR_TOKEN, undefined);
      assert.equal(process.env.AWCE_DISPATCH_MCP_TOKEN, 'dispatch-test-secret');
      assert.equal(args.at(-1), '-');
      const mode = readFileSync(0, 'utf8');
      if (mode === '续跑') assert.deepEqual(args.slice(-3), ['resume','${id}','-']);
      else assert(!args.includes('resume'));
      send({type:'thread.started', thread_id:'${id}'});
      if (mode === 'fail') send({type:'turn.failed',error:{message:'denied dispatch-test-secret'}});
      if (mode === 'wait') setInterval(() => {}, 500);
      if (mode === '续跑') {
        send({type:'error',message:'retrying'});
        send({type:'item.completed',item:{type:'command_execution',aggregated_output:'private'}});
        send({type:'item.completed',item:{type:'agent_message',text:'完成'}});
        process.stdout.write(JSON.stringify({type:'turn.completed'}));
      }
    }
  `);
  const sessions = [], progress = [];
  const options = {agentModel:'test-model',engine:{provider:'codex', reasoningEffort:'high', mcpUrl:'http://localhost/api/mcp', dispatchToken:'dispatch-test-secret'},
    agentBin:`node::${cli}`, timeoutMs:5000, onProgress:msg=>progress.push(msg), onSessionId:s=>sessions.push(s)};
  const result = await runAgent(capsule,'续跑',{...options,resumeSessionId:id});
  assert.equal(result.success,true,result.error);
  assert.equal(result.summary,'完成');
  assert.deepEqual(sessions,[id]);
  assert(!progress.join('').includes('private'));
  assert.equal((await runAgent(capsule,'fail',options)).error,'denied [REDACTED]');
  assert.equal((await runAgent(capsule,'incomplete',options)).success,false);
  const pause = new AbortController();
  const stopped = await runAgent(capsule,'wait',{...options,pauseSignal:pause.signal,onSessionId:()=>pause.abort()});
  assert(stopped.paused && !stopped.success);
  const claude = await runAgent(capsule,'hello',{...options,engine:{provider:'claude',mcpConfigPath:'test.json'}});
  assert.equal(claude.summary,'claude OK');
});
