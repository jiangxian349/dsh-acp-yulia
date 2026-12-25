// Compare medians, nearest-rank p95 and pair-wise win counts; keep raw JSON alongside.
import {resolve,join} from 'node:path'
import {readFileSync,writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'

const root=resolve(process.argv[2]||'dist/perf-20261225/paired')
const load=(side,file)=>JSON.parse(readFileSync(join(root,side,file+'.json'),'utf8'))
const percentile=(a,q)=>a.toSorted((x,y)=>x-y)[Math.ceil(q*a.length)-1]
const rounded=x=>Number(x.toFixed(4))
const rows=[]
for(const [file,scene] of [['server','registration'],['first-turn','mock'],['panel','normal'],['panel','large']]){
  const [before,after]=['before','after'].map(side=>{
    const raw=load(side,file)
    return raw.rows||raw[scene]
  })
  assert.ok(before.length===after.length&&before.length%2===1)
  for(const key of Object.keys(before[0])){
    if(typeof before[0][key]!=='number'||key==='baseHeap')continue
    const [a,b]=[before,after].map(group=>group.map(r=>r[key]))
    assert.ok([...a,...b].every(Number.isFinite))
    const [x,y]=[a,b].map(g=>percentile(g,.5))
    const unit=key.endsWith('Ms')?'ms':/Heap|Rss/.test(key)?'bytes':'count'
    const wins=b.filter((v,i)=>v<a[i]).length
    rows.push({scene,metric:key,unit,n:a.length,before:rounded(x),after:rounded(y),
      beforeP95:rounded(percentile(a,.95)),afterP95:rounded(percentile(b,.95)),
      changePct:rounded(100*(y/x-1)),factor:rounded(x/y),wins})
  }
}
const csv=[Object.keys(rows[0]),...rows.map(row=>Object.values(row))].map(v=>v.join(',')).join('\r\n')+'\r\n'
writeFileSync(join(root,'comparison.csv'),csv)
console.log(csv.trim())
