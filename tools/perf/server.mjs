import {join,resolve} from 'node:path'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {mkdirSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {homedir} from 'node:os'
import assert from 'node:assert/strict'

const [src,output,samples='11',other]=process.argv.slice(2)
const root=resolve('dist/perf-20261225')
assert.ok(homedir().startsWith(root), 'Use isolated profile per README')
if (output==='--trial'){
  const path=resolve(src,'antigravity-acp')
  // No warmup, no remote bridge and no live model, proxy or account. Registration
  // and status serialization are measured separately from ACP or WAN latency.
  process.env.DSH_AGY_WARMUP='0'
  process.env.DSH_AGY_ACP_COMMAND='node "'+fileURLToPath(new URL('../../antigravity-acp/test/mock-agy-acp.mjs',import.meta.url))+'"'
  const cleanup=[]
  const ctx={effect(fn){cleanup.unshift(fn())},logger:{info(){}},get(){},llm:{registerAdapter(_p,adapter){
    assert.ok(adapter.listModels); return ()=>{}
  }}}
  const lib=pathToFileURL(join(path,'index.js'))
  global.gc()
  const base=process.memoryUsage()
  const start=performance.now()
  const {apply,fitInbandSystemPrompt}=await import(lib)
  const imported=performance.now()
  apply(ctx)
  const registered=performance.now()
  await new Promise(r=>setImmediate(r))
  global.gc()
  const heap=process.memoryUsage()
  for(const off of cleanup)await off?.()
  if(process.env.DSH_PERF_REGISTER_ONLY==='1'){
    // The distributed entry intentionally has no private doctor module.
    console.log(JSON.stringify({importMs:imported-start,applyMs:registered-imported,registerMs:registered-start,
      idleHeap:heap.heapUsed-base.heapUsed,idleRss:heap.rss-base.rss}))
  }else{
  const {Doctor}=await import(new URL('./doctor/index.js',lib))
  const nodes=Array.from({length:600},(_,i)=>({name:'node-'+i,type:'Vless',delay:i+1}))
  let reads=0
  const doc=new Doctor(ctx,[],{
    getConfig:()=>({enabled:true,clash:{group:'PROXY',enabled:true,nodePriority:[],disabledNodes:[]}}),
    getProxyConfig:()=>({mode:'clash_shared'}),
    async getClashState(){
      reads++
      return {available:true,isolated:false,controller:{},group:'PROXY',activeNode:nodes[0].name,nodes,groups:[]}
    },
    async discoverActiveProxy(){return {source:'clash',url:'',host:'127.0.0.1',port:19000}}
  })
  global.gc()
  const prior=process.memoryUsage().heapUsed
  const initial=performance.now()
  const results=await Promise.all(Array.from({length:32},()=>doc.getStatus()))
  const batchMs=performance.now()-initial
  global.gc()
  const batchHeap=process.memoryUsage().heapUsed-prior
  assert.ok(results.every(v=>v.clash.nodes.length===600&&v.clash.orderedNames.length===600))
  const large='abc多语言😀'.repeat(64000)
  let promptMs=0
  for(let n=0;n<12;n++){
    const before=performance.now()
    const clipped=fitInbandSystemPrompt(large)
    const size=Buffer.byteLength(clipped)
    if(n>=2)promptMs+=(performance.now()-before)/10
    assert.ok(size>119990&&size<=120000)
  }
  console.log(JSON.stringify({importMs:imported-start,applyMs:registered-imported,registerMs:registered-start,promptMs,
    idleHeap:heap.heapUsed-base.heapUsed,idleRss:heap.rss-base.rss,reads,batchMs,batchHeap}))
  }
} else {
  const labels=other?{before:src,after:other}:{single:src}
  const outputs={}
  for (let i=0;i<Number(samples);i++){
    const order=Object.keys(labels)
    if(i%2)order.reverse()
    for(const label of order){
      const text=execFileSync(process.execPath,['--expose-gc',fileURLToPath(import.meta.url),resolve(labels[label]),'--trial'],
        {encoding:'utf8',windowsHide:true,timeout:10000})
      ;(outputs[label]??=[]).push(JSON.parse(text.trim().split('\n').at(-1)))
    }
  }
  for(const [label,rows] of Object.entries(outputs)){
    const dir=resolve(output,other?label:'')
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(dir,'server.json'),JSON.stringify({node:process.version,source:resolve(labels[label]),date:new Date(),rows},null,2))
    console.log(label,Object.fromEntries(Object.keys(rows[0]).map(k=>[k,rows.map(r=>r[k]).sort((a,b)=>a-b)[Math.floor(rows.length/2)]])))
  }
}
