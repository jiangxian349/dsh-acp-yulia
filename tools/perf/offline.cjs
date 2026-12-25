// Preload for the repository tests only. A mock subprocess may call its
// parent's loopback MCP bridge. Everything else stays in this process.
const net = require('node:net')
const child = require('node:child_process')
const path = require('node:path')
const {syncBuiltinESMExports} = require('node:module')
const {homedir} = require('node:os')
const root = path.resolve(__dirname,'../../dist/perf-20261225')
if(!homedir().startsWith(root)) throw Error('Tests need the isolated home directory')
const mock = /mock-agy-acp|flaky-acp/.test(process.argv[1]||'')
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function(...args) {
  const raw = Array.isArray(args[0]) ? args[0] : args
  const opt = typeof raw[0] === 'object' ? raw[0] : {host:raw[1],port:raw[0]}
  const loopback = ['127.0.0.1','::1','localhost'].includes(opt.host||'localhost')
  const allowed = loopback && !opt.path && (mock || process._getActiveHandles().some(
    s => s instanceof net.Server && s.listening && s.address()?.port === Number(opt.port)))
  if (!allowed) {
    process.nextTick(()=>this.destroy(Object.assign(new Error('Offline test'),{code:'ECONNREFUSED'})))
    return this
  }
  return connect.apply(this,args)
}
for (const method of ['execFile','execFileSync','spawn','spawnSync']){
  const real=child[method]
  child[method]=function(bin,args,...rest){
    const leaf=path.basename(String(bin)).toLowerCase()
    if (/^(?:reg|ssh|scutil|.*mihomo.*|agy)(?:\.exe)?$/.test(leaf) && !String(bin).startsWith(root)) {
      if(method==='execFile'){
        const callback=[args,...rest].find(x=>typeof x==='function')
        process.nextTick(()=>callback?.(Error('Offline test'),'',''))
        return {unref(){}}
      }
      throw Error('External process disabled by offline fixture: '+leaf)
    }
    return real.call(this,bin,args,...rest)
  }
}
syncBuiltinESMExports()
