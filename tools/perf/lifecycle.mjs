// Offline functional probes. No installed profile or real ACP executable.
import assert from 'node:assert/strict'
import {resolve,join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {homedir} from 'node:os'
import {once} from 'node:events'
import net from 'node:net'
import {setTimeout as sleep} from 'node:timers/promises'
import {mkdirSync,writeFileSync} from 'node:fs'
import {registerHooks} from 'node:module'

const [src,dest,mode]=process.argv.slice(2)
const root=resolve('dist/perf-20261225')
mkdirSync(dest,{recursive:true})
assert.ok(homedir().startsWith(root),'Use isolated profile')
const path=resolve(src,'antigravity-acp')
process.env.DSH_AGY_WARMUP='0'
process.env.DSH_AGY_ACP_COMMAND='node "'+join(path,'test/mock-agy-acp.mjs')+'"'
const lib=pathToFileURL(join(path,'index.js'))
const {apply,fitInbandSystemPrompt}=await import(lib)
const {Doctor}=await import(new URL('./doctor/index.js',lib))
const {LocalProxyGateway}=await import(new URL('./proxy/gateway.js',lib))
const {ProxyManager}=await import(new URL('./proxy/manager.js',lib))
const faults=[]
const unhandled=e=>faults.push(e.message)
process.on('unhandledRejection',unhandled)
const checks=[]
async function check(title,run) {
  try {const details=await run();checks.push({title,ok:true,details});console.log('PASS',title,details??'')}
  catch(e){checks.push({title,ok:false,error:e.message});console.log('FAIL',title,e.message)}
}
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve}}
const state={available:true,controller:{},group:'PROXY',activeNode:'initial',nodes:['initial','B','C'].map(name=>({name})),groups:[]}
const deps={
  getConfig:()=>({enabled:true,clash:{enabled:true,group:'PROXY',nodePriority:[],disabledNodes:[]}}),
  getProxyConfig:()=>({mode:'clash_shared'}),getClashState:async()=>({...state}),
  discoverActiveProxy:async()=>({source:'clash',url:'',host:'127.0.0.1',port:19000}),
  closeGoogleConnections:async()=>({closedCount:0})}
await check('32 concurrent status readers share exactly one read and do not cache settled values',async()=>{
  let calls=0
  const doc=new Doctor({},[],{...deps,getClashState:async()=>{calls++;return {...state}}})
  await Promise.all(Array.from({length:32},()=>doc.getStatus()))
  assert.equal(calls,1)
  await doc.getStatus()
  assert.equal(calls,2)
})
await check('separate manual selections are serialized, the last request wins',async()=>{
  let active='initial',peak=0,running=0
  const doc=new Doctor({},[],{...deps,getClashState:async()=>({...state,activeNode:active}),
    selectClashNode:async(_ctl,_group,node)=>{peak=Math.max(peak,++running);await sleep(node==='B'?35:2);active=node;running--;return {ok:true}}})
  const res=await Promise.all(['B','C'].map(node=>doc.selectClashNodeManually({node})))
  assert.deepEqual([active,peak,res[1].from],['C',1,'B'])
})
await check('an accepted node selection survives failed connection cleanup and invalidates stale status',async()=>{
  let reset=0,invalid=0,saved
  const doc=new Doctor({},[],{...deps,proxyManager:{invalidateCache(){invalid++},gateway:{resetActiveTunnels(){reset++}}},
    getClashState:async()=>({...state,isolated:true}),saveProxyConfig:p=>{saved=p;return p},
    selectClashNode:async()=>({ok:true}),closeGoogleConnections:async()=>{throw Error('cleanup unavailable')}})
  const res=await doc.selectClashNodeManually({node:'B'})
  assert.ok(res.ok&&res.warning&&reset&&invalid&&saved.isolated.node==='B')
})
await check('failed diagnosis has no detached rejected promises',async()=>{
  const doc=new Doctor({},[],{...deps,getConfig(){throw Error('doctor fixture failure')}})
  const mark=faults.length
  const answers=await Promise.allSettled(Array.from({length:8},()=>doc.diagnose()))
  await sleep(5)
  assert.ok(answers.every(res=>res.status==='rejected'))
  assert.equal(faults.length-mark,0)
})
await check('a deferred sidecar start cannot outlive manager disposal',async()=>{
  let running=false
  const started=deferred(),launch=deferred()
  const sidecar={isRunning:()=>running,stop:async()=>{running=false},
    ensureStarted:async()=>{started.resolve();await launch.promise;running=true;return {ok:true,port:19000}}}
  const manager=new ProxyManager({getProxyConfig:()=>({mode:'clash_isolated'}),deps:{sidecar}})
  const pending=manager.resolveUpstream().catch(()=>{})
  await started.promise
  const closing=manager.close()
  launch.resolve()
  await Promise.all([pending,closing])
  assert.equal(running,false)
})
for(const method of ['CONNECT','GET'])await check(method+' waiting for upstream selection is dropped across route reset',async()=>{
  const entered=deferred(),gate=deferred()
  const gw=new LocalProxyGateway({requireAuth:false,resolveUpstream:async()=>{
    entered.resolve();await gate.promise;return {mode:'error',error:'fixture'} }})
  const {port}=await gw.start()
  const client=net.connect({host:'127.0.0.1',port})
  client.on('error',()=>{})
  try{
    await once(client,'connect')
    client.write(method+' '+(method==='CONNECT'?'offline.invalid:443':'http://offline.invalid/')+' HTTP/1.1\r\nHost: offline.invalid\r\n\r\n')
    const seen=await Promise.race([entered.promise.then(()=>true),sleep(120).then(()=>false)])
    assert.ok(seen)
    const done=new Promise(r=>client.once('close',()=>r(true)))
    client.resume()
    gw.resetActiveTunnels('test')
    assert.ok(await Promise.race([done,sleep(140).then(()=>false)]),'pending client remains')
  } finally {gate.resolve();client.destroy();await gw.close()}
})
await check('closing a gateway drains a pending startup before returning',async()=>{
  const gw=new LocalProxyGateway({requireAuth:false,resolveUpstream:async()=>({mode:'error'})})
  let settled=false
  const opening=gw.start().then(()=>true,()=>false).finally(()=>{settled=true})
  await gw.close()
  const drained=gw.startingPromise==null
  const started=await opening
  assert.ok(drained&&settled&&!started&&!gw.port)
})
await check('immediate unload leaves zero bridge listeners after twenty hot reloads',async()=>{
  const before=new Set(process._getActiveHandles())
  const cleanup=[]
  for(let i=0;i<20;i++){
    apply({effect(fn){cleanup.unshift(fn())},get(){},logger:{info(){}},llm:{registerAdapter(){return ()=>{}}}})
    await Promise.all(cleanup.splice(0).map(fn=>fn?.()))
  }
  await sleep(40)
  const leaked=process._getActiveHandles().filter(h=>!before.has(h)&&h instanceof net.Server&&h.listening)
  for(const s of leaked)s.close()
  assert.equal(leaked.length,0)
})
await check('Unicode system prompt matches frozen reference and byte budget',async()=>{
  const reference=resolve(process.env.YULIA_BASELINE || join(root,'before'),'antigravity-acp/index.js')
  assert.notEqual(pathToFileURL(reference).href,lib.href,'provide a separate YULIA_BASELINE checkout')
  const original=await import(pathToFileURL(reference))
  for(const bytes of [1,2,3,4,5,10,107,199,216,1000,16000,119999]){
    for(const s of ['初始😀αabc','foo/bar🔩','a','\r\n边缘🧭']){
      const text=s.repeat(120000)
      const value=fitInbandSystemPrompt(text,bytes)
      assert.ok(Buffer.byteLength(value)<=bytes)
      assert.equal(value,original.fitInbandSystemPrompt(text,bytes))
      assert.ok(!value.includes('\uFFFD')&&value.isWellFormed())
    }
  }
})
await check('late check on the previous route cannot overwrite a manual switch',async()=>{
  const entered=deferred(),release=deferred()
  let active='initial',calls=0
  const ok=async()=>({ok:true,status:200,delayMs:35,cloudcode:{elapsedMs:35},oauth2:{elapsedMs:34}})
  const runtime={statusSnapshot:()=>({mode:'local',mcpPort:18900,linkAlive:true,streamingConversations:0})}
  const doc=new Doctor({},[runtime],{...deps,checkLocalPortListening:ok,probeGoogleViaProxy:ok,
    probeGoogleViaProxyUrl:ok,probeGoogleDirect:ok,checkAgyAuth:async()=>({ok:true,status:'signed_in'}),
    getClashState:async()=>{const node=active;if(!calls++){entered.resolve();await release.promise}
      return {...state,mixedPort:19000,activeNode:node}},
    selectClashNode:async(_ctl,_group,node)=>{active=node;return {ok:true}}})
  const checkA=doc.diagnose({repair:false})
  await entered.promise
  try{assert.ok((await doc.selectClashNodeManually({node:'B'})).ok)}finally{release.resolve()}
  const answer=await checkA
  assert.ok(answer.aborted&&doc.lastReport==null,'old report leaked into route B: '+doc.lastReport?.clash?.activeNode)
  const fresh=await doc.diagnose({repair:false})
  assert.ok(!fresh.aborted&&doc.lastReport===fresh)
})
await check('forced quota wins against a late background response without manual invalidation',async()=>{
  const {applyQuota,invalidateQuotaCache}=await import(new URL('./quota.js',lib))
  const first=deferred(),release=deferred()
  const effects=[]
  let route,calls=0
  const effect=fn=>effects.unshift(fn())
  const ctx={effect,tools:{register(){return ()=>{}}},inject(deps,fn){if(deps.includes('connection')){
    fn({effect,connection:{fetch:{register(def){route=def;return ()=>{}}}}})
  }}}
  const rt={route:{provider:'antigravity',id:'primary'},catalog:{list:()=>[]},queryLocalUsage:async()=>{
    const n=++calls
    if(n===1){first.resolve();await release.promise}
    return {ok:true,text:'### Quota\n- **Gemini Models**:\n  - Five Hour: '+(n===1?11:88)+'%\n'}
  }}
  const fetchQuota=async force=>await (await route.fetch({text:async()=>JSON.stringify({force})})).json()
  process.env.DSH_AGY_ALLOW_MOCK_QUOTA='1'
  invalidateQuotaCache()
  try{
    applyQuota(ctx,[rt])
    const pending=fetchQuota(false)
    await first.promise
    const forced=fetchQuota(true)
    await sleep(15)
    release.resolve()
    await Promise.all([pending,forced])
    assert.equal((await fetchQuota(false)).accounts?.[0]?.gemini?.fiveHour?.remaining,0.88)
    assert.equal(calls,2)
  }finally{
    release.resolve()
    delete process.env.DSH_AGY_ALLOW_MOCK_QUOTA
    for(const fn of effects)await fn?.()
    invalidateQuotaCache()
  }
})
for(const [label,set,expected] of [
  ['empty',['',''],[3,4]],['invalid',['unknown','NaN'],[3,4]],['explicit',['2','8'],[2,8]],
])await check('session limits: '+label,async()=>{
  // Read the actual private constants in a fresh module instance. No production test exports.
  const url=lib.href+'?settings='+label
  const hooks=registerHooks({load(id,ctx,next){
    const result=next(id,ctx)
    if(id!==url)return result
    return {...result,source:result.source.toString()+'\nexport {MAX_SOFT_SESSIONS,MAX_HARD_SESSIONS}\n'}
  }})
  try{
    ;[process.env.DSH_AGY_MAX_SESSIONS,process.env.DSH_AGY_MAX_SESSIONS_HARD]=set
    const mod=await import(url)
    assert.deepEqual([mod.MAX_SOFT_SESSIONS,mod.MAX_HARD_SESSIONS],expected)
  }finally{
    hooks.deregister()
    delete process.env.DSH_AGY_MAX_SESSIONS
    delete process.env.DSH_AGY_MAX_SESSIONS_HARD
  }
})
await sleep(20)
process.removeListener('unhandledRejection',unhandled)
writeFileSync(join(dest,'lifecycle.json'),JSON.stringify({src,checks,unhandled:faults},null,2))
console.log('passed',checks.filter(r=>r.ok).length,'of',checks.length,'unhandled',faults.length)
if(mode!=='baseline'&&(!checks.every(r=>r.ok)||faults.length))process.exitCode=1
