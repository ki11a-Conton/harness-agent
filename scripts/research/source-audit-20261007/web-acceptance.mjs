// Post-fix production Web acceptance: real processes, restart and HTTP boundaries.
// Rebuild the checkout first. Results go to HARNESS_SOURCE_AUDIT_OUT or .ci/source-audit-20261007.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { readdir, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuditWorkspace, ownChildProcess, finishAudit } from './process-owner.mjs';
const root=await createAuditWorkspace();
const repo=fileURLToPath(new URL('../../../',import.meta.url));
const sourceSha=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const outputDir=resolve(process.env.HARNESS_SOURCE_AUDIT_OUT ?? join(repo,'.ci','source-audit-20261007'));
await mkdir(outputDir,{recursive:true});
const processes=[]; const records=[];

// The CI annotation only includes the first line of an execFile failure. Never
// put host stderr, paths, or message contents into that public diagnostic.
let phase = 'first-start';
function report(error) {
  const code = error?.code ?? error?.name;
  const reason = typeof code === 'string' && /^[A-Za-z_]{1,48}$/.test(code) ? code : 'error';
  const values = Number.isInteger(error?.actual) && Number.isInteger(error?.expected)
    ? ' actual=' + error.actual + ' expected=' + error.expected : '';
  console.error('WEB_AUDIT_FAILURE phase=' + phase + ' reason=' + reason + values);
}
async function check(id, fn) {
  try { records.push({id,passed:true,observed:await fn()}); }
  catch(error) { report(error); records.push({id,passed:false,error:error.stack ?? String(error)}); }
}
async function start() {
  const cp=spawn(process.execPath,[join(repo,'apps/web/dist/main.js')],{cwd:root,env:{...process.env,OPENAI_API_KEY:'',OPENAI_MODEL:'',HARNESS_DATA_DIR:join(root,'data'),HARNESS_WEB_PORT:'0',HARNESS_WEB_HOST:'127.0.0.1'},stdio:['ignore','pipe','pipe']});
  const owner=ownChildProcess(cp); processes.push(owner); let out='',err=''; cp.stderr.on('data',s=>{err+=s.toString();});
  const port=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('web startup timeout: '+err)),10000);
    cp.once('error',error=>{clearTimeout(timer);reject(error);});
    cp.once('exit',code=>{
      clearTimeout(timer);
      const reason = /HARNESS_DATA_DIR_(?:IN_USE|LEASE_FAILED)/.exec(err)?.[0] ?? 'WEB_EARLY_EXIT';
      reject(Object.assign(new Error('web exited '+code+': '+err), { code: reason }));
    });
    cp.stdout.on('data',s=>{out+=s.toString();const m=/listening on http:\/\/127\.0\.0\.1:(\d+)\r?\n/.exec(out);if(m){clearTimeout(timer);resolve(Number(m[1]));}});
  });
  return {port,stop:()=>owner.stop()};
}
async function http(port,path,headers={},body) {
  return await new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method:body===undefined?'GET':'POST',headers:{...headers,...(body===undefined?{}:{'Content-Length':Buffer.byteLength(body)})}},res=>{
      let bytes=''; res.setEncoding('utf8'); res.on('data',s=>{bytes+=s;}); res.on('error',reject);
      res.on('end',()=>{
        try { resolve({status:res.statusCode,body:JSON.parse(bytes)}); }
        catch (error) { reject(error); }
      });
    });
    req.on('error',reject); req.end(body);
  });
}

// HTTP 200 means admission, not completion. The offline stub terminates with
// MODEL_ERROR. Match the exact turn: /api/events replays the first turn after
// restart too. Do not shut the host down in the middle of its durable writes.
async function waitForStubTurn(port, from, message) {
  const stream = await fetch('http://127.0.0.1:' + port + '/api/events?from=' + from,
    { signal: AbortSignal.timeout(5000), redirect: 'error' });
  assert.equal(stream.status, 200);
  let pending = '';
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const { event } = JSON.parse(line.slice(6));
      if (event?.turnId !== message.turnId || event.sessionId !== message.sessionId) continue;
      if (!['turn.completed', 'turn.failed', 'turn.cancelled'].includes(event.type)) continue;
      assert.equal(event.type, 'turn.failed');
      assert.equal(event.payload.error?.code, 'MODEL_ERROR');
      return event.turnId;
    }
  }
  throw new Error('Web event stream closed before the offline turn settled');
}

const from = 'audit-session-20261007';
async function submit(port, text, previous) {
  const label = previous ? 'B15-restart' : 'first';
  phase = label + '-post';
  const post = await http(port, '/api/messages', {'Content-Type':'application/json'}, JSON.stringify({from,text}));
  assert.equal(post.status, 200);
  assert.equal(post.body.ok, true);
  phase = label + '-history';
  let history;
  for (let i = 0; i < 50; i++) {
    const response = await http(port, '/api/history?from=' + from);
    assert.equal(response.status, 200);
    history = response.body;
    if (history.messages.some(m => m.role === 'user' && m.content === text)) break;
    await new Promise(r => setTimeout(r, 20));
  }
  const matches = history.messages.filter(m => m.role === 'user' && m.content === text);
  assert.equal(matches.length, 1);
  const message = matches[0];
  assert.equal(message.sessionId, history.sessionId);
  assert.ok(message.turnId);
  if (previous) {
    assert.equal(history.sessionId, previous.sessionId);
    assert.notEqual(message.turnId, previous.turnId);
  }
  phase = label + '-terminal';
  const turnId = await waitForStubTurn(port, from, message);
  return { sessionId: history.sessionId, turnId, count: history.messages.length };
}

let primaryError;
try {
  const first = await start();
  const before = await submit(first.port, 'audit persistence message');
  await check('B14-web-host-origin-boundary',async()=>{
    phase = 'B14-host';
    const hostileHost=await http(first.port,'/api/sessions',{Host:'rebind.audit.invalid:'+first.port});assert.equal(hostileHost.status,403);
    phase = 'B14-origin';
    const crossOrigin=await http(first.port,'/api/messages',{'Content-Type':'text/plain',Origin:'https://cross-origin.audit.invalid','Sec-Fetch-Site':'cross-site'},JSON.stringify({from:'audit-external-20261007',text:'untrusted cross-origin message'}));assert.equal(crossOrigin.status,403);
    phase = 'B14-media-type';
    const badType=await http(first.port,'/api/messages',{'Content-Type':'text/plain'},JSON.stringify({from,text:'invalid media type'}));assert.equal(badType.status,415);
    phase = 'B14-foreign-history';
    const foreignHistory=await http(first.port,'/api/history?from=audit-external-20261007');
    assert.equal(foreignHistory.status, 200);
    assert(!foreignHistory.body.messages.some(m=>m.content==='untrusted cross-origin message'));
    return {foreignHostReadStatus:hostileHost.status,foreignHostSessionCount:0,crossOriginTextPlainPostStatus:crossOrigin.status,crossOriginMessagePersisted:false,note:'native HTTP reproduction of accepted Host/Origin; no browser DNS exploit claimed'};
  });
  phase = 'first-stop';
  await first.stop();
  phase = 'B15-saved-files';
  const saved=await readdir(join(root,'data','sessions'));assert(saved.length>=1);
  await check('B15-web-restart-session-binding-lost',async()=>{
    phase = 'B15-start';
    const second = await start();
    phase = 'B15-restored-history';
    const after = await http(second.port,'/api/history?from=' + from);
    assert.equal(after.status, 200);
    assert.equal(after.body.sessionId, before.sessionId);
    assert(after.body.messages.some(m => m.role === 'user' && m.turnId === before.turnId && m.content === 'audit persistence message'));
    phase = 'B15-restored-sessions';
    const sessions = await http(second.port,'/api/sessions');
    assert.equal(sessions.status, 200);
    assert.equal(sessions.body.sessions.length, 1);
    assert.equal(sessions.body.sessions[0].from, from);
    assert.equal(sessions.body.sessions[0].sessionId, before.sessionId);
    const reopened = await submit(second.port, 'message after restart', before);
    phase = 'B15-stop';
    await second.stop();
    return {beforeSessionId:before.sessionId,beforeMessageCount:before.count,persistedSessionFiles:saved.length,afterRestartHistory:after.body,afterRestartSessionList:sessions.body.sessions,newSessionIdForSameFrom:reopened.sessionId,settledTurnIds:[before.turnId,reopened.turnId]};
  });
} catch(error) {report(error); primaryError=error;} finally {
  phase = 'cleanup';
  try { await finishAudit(processes,root,primaryError); }
  catch (error) { if (error !== primaryError) report(error); throw error; }
}
await writeFile(join(outputDir,'web-acceptance-results.json'),JSON.stringify({sourceSha,paidProviderCalls:0,kind:'post-fix-production-web-acceptance',records},null,2)+'\n');
console.log(JSON.stringify(records,null,2));

process.exitCode=records.some(record=>!record.passed)?1:0;
