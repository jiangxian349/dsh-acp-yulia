// Include the deferred bridge creation in a real adapter → local mock process turn.
import assert from 'node:assert/strict'
import {mkdirSync,writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {homedir,tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

const [src,dest,samples='11',other]=process.argv.slice(2)
const base=resolve('dist/perf-20261225')
assert.ok(homedir().startsWith(base)&&tmpdir().startsWith(base)&&process.env.NODE_OPTIONS?.includes('offline.cjs'),'use isolate.ps1')
if(dest==='--trial'){
  const path=resolve(src,'antigravity-acp')
  const prefix=join(tmpdir(),'turn-'+process.pid+'-'+Date.now())
  Object.assign(process.env,{
    DSH_AGY_WARMUP:'0',DSH_AGY_MCP_PORT:'0',DSH_AGY_NO_TUNNEL:'1',DSH_AGY_DOCTOR:'0',
    DSH_AGY_SESSION_STORE:prefix+'-store.json',MOCK_LOG:prefix+'.log',MOCK_STATE:prefix+'.json',
    DSH_AGY_ACP_COMMAND:'node "'+fileURLToPath(new URL('../../antigravity-acp/test/mock-agy-acp.mjs',import.meta.url))+'"',
  })
  const effects=[]
  let adapter
  const ctx={effect(fn){effects.unshift(fn())},logger:{info(){}},get(){},llm:{
    registerAdapter(_id,value){adapter=value;return ()=>{}}
  }}
  const url=pathToFileURL(join(path,'index.js'))
  const start=performance.now()
  const {apply}=await import(url)
  apply(ctx)
  const registered=performance.now()
  let elapsed
  try{
    const stream=adapter.stream({provider:'antigravity',model:'gemini-4-hydrogen',sessionId:'turn-one',
      messages:[{role:'user',id:'example',content:[{type:'text',text:'fixture'}]}],
      tools:[],reasoningEffort:'medium',signal:AbortSignal.timeout(7000)})
    let answer='',first,failure
    for await(const chunk of stream){
      if(chunk.type==='text-delta'){first??=performance.now();answer+=chunk.text}
      if(chunk.type==='finish')failure=chunk.reason?.failure
    }
    const done=performance.now()
    assert.ok(!failure&&answer.includes('mock answer'),JSON.stringify({failure,answer}))
    elapsed={firstTokenMs:first-start,firstTurnMs:done-start,streamMs:done-registered}
  }finally{for(const off of effects)await off?.()}
  console.log(JSON.stringify(elapsed))
}else{
  const labels={before:resolve(src),after:resolve(other)}
  const data={before:[],after:[]}
  for(let i=0;i<Number(samples);++i){
    const order=Object.keys(labels)
    if(i%2)order.reverse()
    for(const label of order){
      const out=execFileSync(process.execPath,[fileURLToPath(import.meta.url),labels[label],'--trial'],
        {encoding:'utf8',windowsHide:true,timeout:15000})
      data[label].push(JSON.parse(out.trim().split('\n').at(-1)))
    }
  }
  for(const [label,rows] of Object.entries(data)){
    const path=resolve(dest,label)
    mkdirSync(path,{recursive:true})
    writeFileSync(join(path,'first-turn.json'),JSON.stringify({node:process.version,source:labels[label],date:new Date(),rows},null,2))
    console.log(label,Object.fromEntries(Object.keys(rows[0]).map(k=>[k,rows.map(r=>r[k]).sort((a,b)=>a-b)[Math.floor(rows.length/2)]])))
  }
}
