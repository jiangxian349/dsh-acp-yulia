import assert from 'node:assert/strict'
import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
export async function verifyPanels(withPanel,dir,baseline) {
  const checks=[]
  async function test(title,run,count=12,scene='overview') {
    try{
      const details=await withPanel(count,scene,650,false,run)
      checks.push({title,ok:true,details})
      console.log('PASS',title,details??'')
    }catch(error){
      console.error('FAIL',title,error.message.slice(0,500))
      checks.push({title,ok:false,error:error.stack})
    }
  }
  for(const [which,body,expected] of [['status',false,20000],['status',true,20000],['providers',false,5000],
    ['providers',true,5000],['quota',false,150000],['quota',true,150000],['select',false,30000]]){
    await test('deadline '+which+(body?' response body':' headers'),async page=>{
      const result=await page.evaluate(async({which,body,expected})=>{
        const b=window.bench
        const native=window.setTimeout
        const target=which==='quota'?'/api/agy-subscription/status':
          which==='select'?'/api/agy-doctor/clash/select':'/api/agy-doctor/'+which
        if(which==='select')await b.expand('clash')
        // post() installs the timer immediately before fetch. Run only this
        // deadline early, leaving parallel model and subsequent status reads alone.
        let signal,budget,called=0,timer,busyBefore
        const busy=()=>which!=='providers'&&(!b.button('刷新')||b.button('刷新').disabled)
        window.setTimeout=(fn,ms,...args)=>{
          const id=native(fn,ms,...args)
          timer={id,fn,ms,args}
          return id
        }
        b.interceptor=async(url,options)=>{
          if(url===target){
            signal=options.signal
            ++called
            budget=timer?.ms
            if(budget===expected){
              const {id,fn,args}=timer
              clearTimeout(id)
              native(()=>{busyBefore=busy();fn(...args)},30)
            }
            const never=new Promise(()=>{})
            return body?{ok:true,json:()=>never}:never
          }
          return b.mock(url,options)
        }
        if(which==='providers')b.badge('custom-alias')
        else if(which==='select')b.select('香港 · 02').click()
        else b.button('刷新').click()
        await new Promise(r=>native(r,160))
        const result={called,budget,aborted:!!signal?.aborted,busyBefore,busy:busy()}
        window.setTimeout=native
        return result
      },{which,body,expected})
      assert.ok(result.called===1&&result.budget===expected&&result.aborted&&!result.busy
        && (which==='providers'||result.busyBefore),JSON.stringify(result))
      return result
    })
  }
  const expand=page=>page.evaluate(()=>window.bench.expand('clash'))
  const text=page=>page.locator('main').innerText()
  const row=(page,name)=>page.locator('.dsh-agy-node-row').filter({hasText:name})
  const idle=async page=>page.waitForFunction(()=>window.bench.button('刷新')&&!window.bench.button('刷新').disabled,null,{timeout:2000})
  await test('6000 nodes: accessible window, resize, End key, search, Escape and reposition',async page=>{
    await expand(page)
    const list=page.getByRole('list',{name:'节点优先级'})
    assert.equal(await list.getByRole('listitem').count(),14)
    await list.evaluate(el=>{el.scrollTop=3456*46})
    await page.waitForFunction(()=>document.querySelector('[aria-posinset="3457"]'))
    await page.setViewportSize({width:380,height:810})
    await page.waitForFunction(()=>document.querySelector('[data-node-list][data-compact=true]'))
    const anchor=await list.evaluate(el=>el.scrollTop)
    assert.ok(Math.abs(anchor-3456*76)<76,'anchor '+anchor)
    await list.focus()
    await page.keyboard.press('End')
    await page.waitForFunction(()=>document.querySelector('[aria-posinset="6000"]'),null,{timeout:2500})
    const geometry=await list.evaluate(el=>{
      const last=el.querySelector('[aria-posinset="6000"]')
      return {items:el.querySelectorAll('[role=listitem]').length,size:last.getAttribute('aria-setsize'),
        bottom:Math.round(last.getBoundingClientRect().bottom-el.getBoundingClientRect().bottom),
        overflow:el.scrollWidth-el.clientWidth,page:document.documentElement.scrollWidth-innerWidth}
    })
    assert.deepEqual(geometry,{items:14,size:'6000',bottom:0,overflow:0,page:0})
    const field=page.getByRole('searchbox',{name:'搜索节点'})
    await field.fill('区域 5999')
    const last=row(page,'区域 5999')
    assert.equal(await last.getAttribute('draggable'),'false')
    await last.getByRole('button',{name:/置顶/}).press('Enter')
    await idle(page)
    assert.ok(await page.evaluate(()=>window.bench.snapshot().config.clash.nodePriority[0].includes('5999')))
    await field.press('Escape')
    assert.equal(await field.inputValue(),'')
    assert.equal(await last.getAttribute('aria-posinset'),'1')
    assert.equal(await list.evaluate(el=>el.scrollTop),0)
    assert.equal(await last.getAttribute('draggable'),'true')
    return geometry
  },6000)
  await test('per-node and batch testing, delay sort, default order and drag/drop',async page=>{
    await expand(page)
    await row(page,'香港').getByRole('button',{name:/测速/}).click()
    await idle(page)
    assert.deepEqual(await page.evaluate(()=>window.bench.requests.find(r=>r.url.endsWith('/test')).body.nodes),['香港 · 02'])
    await page.getByRole('button',{name:'Google 测速'}).click()
    await idle(page)
    await page.getByRole('button',{name:'按延迟排序'}).click()
    await idle(page)
    assert.equal(await row(page,'香港').getAttribute('aria-posinset'),'1')
    await page.getByRole('button',{name:'默认排序'}).click()
    await idle(page)
    assert.equal(await row(page,'东京').getAttribute('aria-posinset'),'1')
    await row(page,'香港').dragTo(row(page,'东京'))
    await idle(page)
    assert.equal(await row(page,'香港').getAttribute('aria-posinset'),'1')
  })
  await test('five proxy modes, hot switch and shared group save',async page=>{
    await expand(page)
    const mode=name=>page.locator('[data-proxy-mode="'+name+'"]')
    assert.equal(await page.locator('[data-proxy-mode]').count(),5)
    for(const name of ['direct','custom','auto','clash_shared']){
      await mode(name).click();await idle(page)
      assert.equal(await mode(name).getAttribute('aria-pressed'),'true')
      assert.equal(await page.evaluate(()=>window.bench.snapshot().proxyConfig.mode),name)
    }
    await page.getByLabel('策略组',{exact:true}).selectOption('GLOBAL')
    await idle(page)
    assert.equal(await page.evaluate(()=>window.bench.snapshot().config.clash.group),'GLOBAL')
  })
  await test('selection failure preserves current node and restores controls',async page=>{
    await expand(page)
    await page.evaluate(()=>window.bench.select('香港 · 02').click())
    await idle(page)
    assert.match(await text(page),/节点暂时不可达/)
    assert.ok(await row(page,'东京').getAttribute('data-active'))
    assert.equal(await page.evaluate(()=>window.bench.select('香港 · 02').disabled),false)
  },12,'failure')
  for(const partial of [false,true]){
    await test('switch disabled node: '+(partial?'partial cleanup and failed save':'enable and refresh quota'),async page=>{
      await expand(page)
      await page.evaluate(partial=>{
        const b=window.bench
        if(partial)b.interceptor=async(url,options)=>{
          if(url.endsWith('/config'))return Response.json({ok:false,error:'保存失败'})
          const reply=await b.mock(url,options)
          return url.endsWith('/select')?Response.json({...await reply.json(),warning:'旧连接清理失败'}):reply
        }
        b.select('伦敦 · 09').click()
      },partial)
      await idle(page)
      const content=await text(page)
      assert.ok(await row(page,'伦敦').getAttribute('data-active'))
      assert.equal(await row(page,'伦敦').getByRole('checkbox').isChecked(),!partial)
      assert.equal(content.includes('已自动恢复参与故障切换'),!partial)
      assert.equal(content.includes('旧连接清理失败'),partial)
      assert.equal(content.includes('自动切换设置未保存'),partial)
      assert.equal(await page.evaluate(()=>window.bench.log.filter(x=>x==='quota').length),2)
    })
  }
  await test('fresh objects from model directory do not trigger a render loop',async page=>{
    const selected=await page.evaluate(async()=>{
      const b=window.bench,read=b.dir.getSnapshot
      b.dir.getSnapshot=()=>structuredClone(read())
      await b.expand('models')
      return document.querySelector('[data-current-model]')?.getAttribute('data-current-model')
    })
    assert.equal(selected,'gemini-3.1-pro')
  })
  await test('disabling unrelated badges aborts alias requests, retry maps a custom account',async page=>{
    const result=await page.evaluate(async()=>{
      const b=window.bench
      let first,calls=0
      b.interceptor=async(url,options)=>{
        if(url.endsWith('/providers')){
          if(!calls++){first=options.signal;return new Promise(()=>{})}
          return Response.json({ok:true,providers:['my-route']})
        }
        return b.mock(url,options)
      }
      b.badge('chatgpt-yulia')
      b.badge('deepseek')
      const initial=b.log.slice()
      b.badge('unknown')
      b.badge('deepseek')
      const aborted=!!first?.aborted
      b.quota.accounts.push({...b.quota.accounts[0],provider:'my-route',id:'new'})
      b.badge('my-route')
      await new Promise(r=>setTimeout(r,60))
      const visible=!!document.querySelector('.dsh-agy-badge')
      b.blank()
      return {initial,aborted,calls,visible,listeners:b.listeners.size,quota:b.log.filter(x=>x==='quota').length}
    })
    assert.deepEqual(result,{initial:['quota','read'],aborted:true,calls:2,visible:true,listeners:0,quota:2})
  })
  await test('24 hot reloads: subscriptions, timers, styles, observers, late requests',async page=>{
    const result=await page.evaluate(async()=>{
      const b=window.bench
      b.unmount()
      const clocks=new Set(),observers=new Set(),visibility=new Set()
      const native={setInterval:setInterval.bind(window),clearInterval:clearInterval.bind(window),ResizeObserver}
      window.setInterval=(...args)=>{const id=native.setInterval(...args);clocks.add(id);return id}
      window.clearInterval=id=>{clocks.delete(id);native.clearInterval(id)}
      window.ResizeObserver=class extends native.ResizeObserver{
        observe(...args){observers.add(this);super.observe(...args)}
        disconnect(){observers.delete(this);super.disconnect()}
      }
      for(const name of ['addEventListener','removeEventListener']){
        const original=document[name].bind(document)
        document[name]=(type,fn,...args)=>{
          if(type==='visibilitychange')visibility[name==='addEventListener'?'add':'delete'](fn)
          return original(type,fn,...args)
        }
      }
      const signals=[]
      for(let i=0;i<24;++i){
        b.interceptor=undefined
        await b.mount()
        await b.expand('clash')
        await b.expand('models')
        b.interceptor=async(url,options)=>{signals.push(options.signal);return new Promise(()=>{})}
        b.button('刷新').click()
        await new Promise(r=>setTimeout(r,5))
        b.unmount()
      }
      await new Promise(r=>setTimeout(r,30))
      return {clocks:clocks.size,visibility:visibility.size,observers:observers.size,listeners:b.listeners.size,
        styles:[...document.querySelectorAll('style')].filter(s=>s.textContent.includes('.dsh-agy-')).length,
        requests:signals.length,aborted:signals.filter(s=>s?.aborted).length}
    })
    assert.deepEqual(result,{clocks:0,visibility:0,observers:0,listeners:0,styles:0,requests:48,aborted:48})
    return result
  },600)
  writeFileSync(join(dir,'panel-checks.json'),JSON.stringify(checks,null,2))
  console.log('passed',checks.filter(t=>t.ok).length,'of',checks.length)
  if(!baseline&&checks.some(t=>!t.ok))process.exitCode=1
}
