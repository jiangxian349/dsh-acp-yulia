import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cpus, release } from 'node:os'
import assert from 'node:assert/strict'
import { fixture, shell } from './panel-fixture.mjs'


const [source,dest,action='all',samples='9'] = process.argv.slice(2)
if (!source || !dest) throw Error('node tools/perf/panel.mjs <source> <output> [models|logs|screens|bench|verify|paired|all] [trials] [current]')
const dir = resolve(dest)
mkdirSync(dir,{recursive:true})
const require = createRequire(resolve(process.env.PERF_DEPS || 'dist/perf-20261225/deps','package.json'))
const {chromium} = require('playwright-core')
const executablePath = [process.env.CHROME_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/chromium','/usr/bin/google-chrome','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(f=>f&&existsSync(f))
if(!executablePath) throw Error('Set CHROME_PATH to a local Chromium binary')
let client = readFileSync(resolve(source,'antigravity-acp/client.js'),'utf8')
const files = {
  react:'react/cjs/react.production.js',scheduler:'scheduler/cjs/scheduler.production.js',
  'react-dom':'react-dom/cjs/react-dom.production.js','react-dom/client':'react-dom/cjs/react-dom-client.production.js',
}
const libs = 'window.lib={};' + Object.entries(files).map(([name,path])=>{
  const src=readFileSync(resolve(require.resolve(path.split('/')[0]+'/package.json'),'..',path.slice(path.indexOf('/')+1)),'utf8')
  return '(function(){const module={exports:{}};(function(module,exports,require){\n'+src+
    '\n})(module,module.exports,id=>window.lib[id]);window.lib["'+name+'"]=module.exports})();'
}).join('\n')
const browser = await chromium.launch({headless:true,executablePath,
  args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--disable-default-apps',
    '--disable-features=MediaRouter,OptimizationHints','--disable-extensions','--disable-gpu','--no-default-browser-check']})
const raw={source:resolve(source),node:process.version,os:release(),cpu:cpus()[0].model,
  chromium:browser.version(),react:require('react/package.json').version,bytes:Buffer.byteLength(client),date:new Date(),
  normal:[],large:[],screens:[]}
const save=()=>writeFileSync(join(dir,raw.screens.length && !raw.normal.length?'screens.json':'panel.json'),JSON.stringify(raw,null,2))
const median=a=>{const b=[...a].sort((x,y)=>x-y);return (b[Math.floor((b.length-1)/2)]+b[Math.floor(b.length/2)])/2}
async function withPanel(count,scene,width,measure,run) {
  const context=await browser.newContext({viewport:{width,height:810},deviceScaleFactor:1,locale:'zh-CN',
    timezoneId:'Asia/Shanghai',colorScheme:scene==='light'?'light':'dark',reducedMotion:'reduce',offline:true})
  const errors=[]
  await context.route('**/*',route=>{errors.push(route.request().url().split('?')[0]);return route.abort()})
  const page=await context.newPage()
  page.setDefaultTimeout(3500)
  page.on('pageerror',error=>errors.push(error.stack))
  page.on('console',m=>{ if(m.type()==='error')errors.push(m.text()) })
  try {
    await page.setContent(shell)
    await page.addScriptTag({content:libs})
    await page.evaluate(fixture,{count,scene,fixed:!measure})
    const channel=await context.newCDPSession(page)
    const memory=async()=>{
      await channel.send('HeapProfiler.collectGarbage')
      const heap=await channel.send('Runtime.getHeapUsage')
      return heap.usedSize
    }
    const base=measure?await memory():0
    const start=await page.evaluate(async code=>{
      const t0=performance.now()
      const init=new Function('window','fetch',code)
      init(window,window.fetch)
      const t1=performance.now()
      const initial=await window.bench.mount()
      return {compileMs:t1-t0,initialMs:initial,readyMs:performance.now()-t0}
    },client)
    await page.evaluate(()=>document.fonts.ready)
    const result = await run(page,memory,base,start)
    await page.evaluate(()=>window.bench.unmount())
    assert.deepEqual(errors,[])
    return result
  } catch(error){
    if(errors.length) console.error(errors.slice(0,2))
    throw error
  } finally {await context.close()}
}
async function screenshots(){
  const scenes = ['overview','diagnosis','nodes','failure','models','light','narrow','quota','shared','custom','connection','multi']
  if(client.includes('插件内核')) scenes.push('compat')
  for(const scene of scenes){
    const width=scene==='narrow'?380:650
    const info=await withPanel(12,scene,width,false,async page=>{
      await page.evaluate(async scene=>{
        const b=window.bench
        if(['narrow','shared','custom','failure'].includes(scene))await b.expand('clash')
        if(scene==='models')await b.expand('models')
        if(scene==='nodes')await b.expand('clash')
        if(scene==='connection'||scene==='compat')await b.expand('connection')
        if(scene==='diagnosis'){
          b.button('立即诊断').click()
          await b.waitFor(()=>document.querySelector('[data-panel=diagnosis-details]'))
        }
        if(scene==='failure'){
          b.select('香港 · 02').click()
          await b.waitFor(()=>b.log.includes('select') && document.querySelector('[data-notice-kind=error]'))
        }
        await document.fonts.ready
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
      },scene)
      if(scene==='connection' && client.includes('插件内核')) {
        assert.match(await page.locator('main').innerText(),/Rust · Node-API/)
      }
      if(scene==='compat') assert.match(await page.locator('main').innerText(),/JavaScript · 兼容模式/)
      const path=join(dir,scene+'.png')
      await page.screenshot({path,fullPage:true,animations:'disabled'})
      return page.evaluate(()=>{
        const el=document.querySelector('main')
        return {width:innerWidth,height:Math.max(innerHeight,document.documentElement.scrollHeight),
          overflow:document.documentElement.scrollWidth-innerWidth,elementOverflow:el.scrollWidth-el.clientWidth,
          dom:el.querySelectorAll('*').length}
      })
    })
    assert.equal(info.overflow,0,scene+' document overflow')
    assert.equal(info.elementOverflow,0,scene+' panel overflow')
    raw.screens.push({scene,...info});save()
    console.log(scene,info.width+'x'+info.height,'overflow',info.overflow,info.elementOverflow)
  }
}
async function bench(count){
  return withPanel(count,'speed',650,true,async(page,memory,base,start)=>{
    const idle=await memory()
    const openMs=await page.evaluate(()=>window.bench.expand('clash'))
    const mounted=await memory()
    const stats=await page.evaluate(async()=>{
      const all=document.querySelectorAll('main *').length
      const rows=document.querySelectorAll('.dsh-agy-node-row').length
      if(!rows) throw Error('no rows')
      const {searchMs,detailsMs}=await window.bench.exercise()
      return {all,rows,searchMs,detailsMs}
    })
    const after=await memory()
    return {...start,openMs,idleHeap:idle-base,openHeap:mounted-base,updateHeap:after-base,baseHeap:base,
      dom:stats.all,rows:stats.rows,searchMs:median(stats.searchMs),detailsMs:median(stats.detailsMs),
      searchSamples:stats.searchMs,detailsSamples:stats.detailsMs}
  })
}
try{
  if(action==='models') await (await import('./panel-models.mjs')).verifyModels(withPanel, dir)
  if(action==='logs') await (await import('./panel-logs.mjs')).verifyLogs(withPanel, dir)
  if(action==='paired'){
    // Same browser, new isolated context per observation, alternating order.
    const after = resolve(process.argv[6])
    const code = {before:client,after:readFileSync(resolve(after,'antigravity-acp/client.js'),'utf8')}
    const data = {before:raw,after:{...raw,source:after,bytes:Buffer.byteLength(code.after),normal:[],large:[]}}
    const order = []
    for(let i=0;i<Number(samples);i++){
      const pair = i%2 ? ['after','before'] : ['before','after']
      order.push(pair)
      for(const n of [12,600]){
        for(const label of pair){
          client=code[label]
          data[label][n===12?'normal':'large'].push(await bench(n))
        }
      }
    }
    for(const label of Object.keys(data)){
      const path=join(dir,label)
      mkdirSync(path,{recursive:true})
      writeFileSync(join(path,'panel.json'),JSON.stringify({...data[label],order},null,2))
    }
    console.log('Paired panel runs per size and version', samples)
  }
  if(action==='verify') await (await import('./panel-checks.mjs')).verifyPanels(withPanel,dir,samples==='baseline')
  if(action==='all'||action==='screens') await screenshots()
  if(action==='all'||action==='bench'){
    for(let i=0;i<Number(samples);i++){
      for(const n of [12,600]){
        const field=n===12?'normal':'large'
        raw[field].push(await bench(n))
        save()
      }
    }
    for(const field of ['normal','large']){
      const arr=raw[field]
      console.log(field,arr.length,Object.fromEntries(Object.keys(arr[0]).filter(k=>typeof arr[0][k]==='number')
        .map(k=>[k,Number(median(arr.map(s=>s[k])).toFixed(3))])))
    }
  }
} finally{await browser.close()}
