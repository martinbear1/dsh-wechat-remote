import test from 'node:test'
import assert from 'node:assert/strict'
import { NodeVoice, nodeVoiceMethods, voiceError } from '../lib/node-voice.js'

const forever = new AbortController().signal
const ready = { reading: true, recognition: true }
const begin = { action: 'begin', sessionId: 'session', messageId: 'message' }
function fixture(options = {}) {
  const operations = []
  const plan = { seq: 19, segments: [{ start: 0, end: 4 }, { start: 4, end: 8 }], voice: 'native', sampleRate: 24000, dispatchBelowMs: 15000 }
  const gateway = {
    async invoke(req) {
      operations.push(req)
      if(req.method==='plan') return options.plan ?? plan
      if(req.method==='catalog') return {selection:{providerId:'deepseek-asr',language:'auto'},providers:[{id:'deepseek-asr',location:'cloud',languages:['auto'],preparation:{phase:'ready'}}],maxAudioBytes:512044,maxDurationSeconds:16, ...options.catalog}
      if(req.method==='transcribe') return options.recognition?.(req) ?? {text:'识别'}
      throw Error('unknown method')
    },
    async stream(req) {
      operations.push(req)
      if(req.method==='follow')return (async function*(){yield {state: 'ready'}})()
      return options.audio?.(req) ?? (async function*(){yield {pcm:'AAAAAA=='}})()
    },
  }
  return { voice:new NodeVoice(gateway,()=>options.methods??ready), operations }
}
test('注册表实际存在且完整时才公布对应能力', ()=>{
  assert.deepEqual(nodeVoiceMethods({get(){throw Error('old host')}}),{reading:false,recognition:false})
  const catalog=new Set(['readAloud/follow','readAloud/plan','speech/catalog','speech/transcribe'])
  const ctx={get:()=>({local:{get:key=>catalog.has(key)}})}
  assert.deepEqual(nodeVoiceMethods(ctx),{reading:false,recognition:true})
  catalog.add('readAloud/synthesize');assert.deepEqual(nodeVoiceMethods(ctx),ready)
})
test('用户只能选择同一条记录，朗读范围、音色、序号均来自原生计划',async ()=>{
  const {voice,operations}=fixture()
  const {id}=await voice.call({...begin,voice:'ignored',text:'ignored',start:123,end:456},forever)
  assert.deepEqual(operations.find(x=>x.method==='plan').args,{target:{sessionId:'session',messageId:'message'}})
  const first=await voice.call({action:'pull',id,serial:0},forever)
  assert.equal(first.boundary,true);assert.equal(first.done,false)
  assert.deepEqual(operations.filter(x=>x.method==='synthesize').map(x=>x.args.request),[
    {sessionId:'session',messageId:'message',seq:19,voice:'native',start:0,end:4}])
  const second=await voice.call({action:'pull',id,serial:1},forever)
  assert.equal(second.done,true);assert.equal(operations.at(-1).args.request.start,4)
  voice.dispose()
})
test('不同连接的票据相互隔离，旧宿主不调用新接口',async ()=>{
  const a=fixture(),b=fixture(),old=fixture({methods:{reading:false,recognition:false}})
  const {id}=await a.voice.call(begin,forever)
  await assert.rejects(b.voice.call({action:'pull',id,serial:0},forever),/进度/)
  assert.deepEqual(await old.voice.call({action:'status'},forever),{reading:false,recordingSeconds:0})
  await assert.rejects(old.voice.call(begin,forever),/未启用/)
  assert.equal(old.operations.length,0);assert.equal(b.operations.length,0)
  a.voice.dispose();b.voice.dispose();old.voice.dispose()
})
test('重复拉取与并发请求在第二次计费前拒绝，断连中止仍在进行的合成',async()=>{
  const started=Promise.withResolvers()
  const {voice,operations}=fixture({audio:req=>(async function*(){
    started.resolve()
    await new Promise((_,reject)=>req.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}))
  })()})
  const {id}=await voice.call(begin,forever),pending=voice.call({action:'pull',id,serial:0},forever)
  await started.promise
  await assert.rejects(voice.call({action:'pull',id,serial:0},forever),/进度/)
  voice.dispose()
  await assert.rejects(pending)
  assert.equal(operations.filter(r=>r.method==='synthesize').length,1)
})
test('ASR 保留宿主更低上限并要求精确选定可用云识别器',async()=>{
  const small=fixture({catalog:{maxAudioBytes:32044,maxDurationSeconds:3}})
  assert.equal((await small.voice.call({action:'status'},forever)).recordingSeconds,1)
  await assert.rejects(small.voice.call({action:'transcribe',audio:'a'.repeat(43000)},forever),/超长/)
  assert.ok(!small.operations.some(x=>x.method==='transcribe'))
  const missing=fixture({catalog:{providers:[{id:'other',location:'cloud',preparation:{phase:'ready'}}]}})
  assert.equal((await missing.voice.call({action:'status'},forever)).recordingSeconds,0)
  await assert.rejects(missing.voice.call({action:'transcribe',audio:'AAAA'},forever))
  small.voice.dispose();missing.voice.dispose()
})
test('ASR 请求至多运行一份，连接关闭向宿主传递取消信号',async()=>{
  const started=Promise.withResolvers()
  const {voice}=fixture({recognition:({signal,args})=>{
    assert.equal(args.request.providerId,'deepseek-asr');started.resolve()
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}))
  }})
  const payload={action:'transcribe',audio:'AAAA'},run=voice.call(payload,forever)
  await started.promise
  await assert.rejects(voice.call(payload,forever),/正在识别/)
  voice.dispose();await assert.rejects(run,/aborted/)
})
test('听写按主机当前选择固定到原生识别器，待机和唤醒均接受，旧手机只允许原 DeepSeek 云端',async()=>{
  for(const [providerId,location,phase,language,expected] of [
    ['sensevoice-local','host-local','ready','zh','zh'],['sensevoice-local','host-local','standby','en','en'],
    ['sensevoice-local','host-local','waking','en','en'],['deepseek-asr','cloud','ready','zh','auto'],
    ['another-native-service','cloud','ready','en','en'],['third-party-local','host-local','ready','zh','zh']]){
    const languages = providerId === 'deepseek-asr' ? ['auto'] : ['auto','en','zh']
    const provider={id:providerId,name:'名称',location,languages,preparation:{phase}}
    const {voice,operations}=fixture({catalog:{selection:{mode:'auto',providerId,language},providers:[provider]}})
    const status=await voice.call({action:'status',recordingOnly:true,recognitionVersion:2},forever)
    assert.deepEqual(status.recognition,{providerId,name:'名称',location,language:expected,seconds:16})
    assert.equal(operations.some(x=>x.method==='follow'),false)
    assert.deepEqual(await voice.call({action:'transcribe-selected',recognition:status.recognition,audio:'AAAA'},forever),{text:'识别'})
    assert.deepEqual(operations.at(-1).args.request,{providerId,language:expected,audioBase64:'AAAA'})
    if(providerId!=='deepseek-asr'){
      assert.equal(status.recordingSeconds,0)
      await assert.rejects(voice.call({action:'transcribe',audio:'AAAA'},forever),/已变更/)
    } else assert.equal(status.recordingSeconds,16)
    voice.dispose()
  }
})
test('录音期间更换服务、处理地点或语言，在把音频交给原生服务前拦截；未准备与未知处理地点不提供录音',async()=>{
  const local={id:'local',location:'host-local',languages:['auto','zh'],preparation:{phase:'ready'}}
  const cloud={id:'deepseek-asr',location:'cloud',languages:['auto'],preparation:{phase:'ready'}}
  const catalog={selection:{providerId:'local',language:'auto'},providers:[local,cloud]}
  const {voice,operations}=fixture({catalog})
  const status=async()=> (await voice.call({action:'status',recordingOnly:true,recognitionVersion:2},forever)).recognition
  const first=await status()
  const send=route=>voice.call({action:'transcribe-selected',recognition:route,audio:'AAAA'},forever)
  catalog.selection.providerId=cloud.id;await assert.rejects(send(first),/变更/)
  const second=await status()
  catalog.selection.providerId=local.id;await assert.rejects(send(second),/变更/)
  catalog.selection.language='zh';await assert.rejects(send(first),/变更/)
  catalog.selection.language='auto';local.location='cloud';await assert.rejects(send(first),/变更/)
  for(const phase of ['unprepared','checking','loading','downloading','unavailable','failed','cancelled','cancelling','other']){
    local.preparation.phase=phase
    assert.equal(await status(),null)
    await assert.rejects(send(first),/不可用/)
  }
  local.preparation.phase='ready';local.location='undisclosed';assert.equal(await status(),null)
  assert.equal(operations.some(x=>x.method==='transcribe'),false)
  voice.dispose()
})
test('错误文案保留账户余额与限流分类并移除供应方原始文本',()=>{
  for(const [code,pattern] of [['quota-exceeded',/余额不足/],['rate-limited',/过于频繁/]]) {
    const result=voiceError({message:'SENSITIVE',details:{code,reason:'SENSITIVE'}})
    assert.match(result.message,pattern);assert.ok(!JSON.stringify(result).includes('SENSITIVE'))
  }
  assert.ok(!voiceError(Error('SENSITIVE')).message.includes('SENSITIVE'))
})

test('连续朗读按已播放帧数授予额度，重放、跨连接及混用旧拉取都不能再次发起合成', async ()=>{
  const {voice,operations}=fixture({audio:()=>(async function*(){for(let i=0;i<24;i++)yield {pcm:'AAAAAA=='}})()})
  const other=fixture()
  const {id,stream}=await voice.call({...begin,stream:true},forever)
  assert.equal(stream,true)
  const packets=[], endings=[]
  const peer={sendBinary:b=>packets.push(Buffer.from(b)),close:(code,reason)=>endings.push([code,reason])}
  assert.throws(()=>other.voice.openSegment(id,0,0,peer))
  await assert.rejects(voice.call({action:'pull',id,serial:0},forever))
  const close=voice.openSegment(id,0,0,peer)
  assert.throws(()=>voice.openSegment(id,0,0,peer))
  const tick=()=>new Promise(resolve=>setImmediate(resolve))
  await tick()
  assert.equal(packets.length,16);assert.equal(endings.length,0)
  await assert.rejects(voice.call({action:'played',id,segment:0,frames:17},forever))
  await voice.call({action:'played',id,segment:0,frames:5},forever)
  await voice.call({action:'played',id,segment:0,frames:5},forever)
  await tick();assert.equal(packets.length,21)
  await voice.call({action:'played',id,segment:0,frames:10},forever)
  await tick();assert.equal(packets.length,24);assert.deepEqual(endings,[[1000,'next']])
  close()
  assert.throws(()=>voice.openSegment(id,1,23,peer))
  assert.throws(()=>voice.openSegment(id,0,0,peer))
  assert.equal(operations.filter(op=>op.method==='synthesize').length,1)
  await voice.call({action:'stop',id},forever)
  assert.throws(()=>voice.openSegment(id,1,24,peer))
  voice.dispose();other.voice.dispose()
})
test('关闭虚拟流或物理连接时终止等待额度的原生合成，不打开下段', async ()=>{
  for(const how of ['virtual','physical']){
    let cleanup=0
    const {voice,operations}=fixture({audio:()=>(async function*(){
      try{for(let i=0;i<30;i++)yield {pcm:'AAAAAA=='}}finally{cleanup++}
    })()})
    const {id}=await voice.call({...begin,stream:true},forever)
    const close=voice.openSegment(id,0,0,{sendBinary(){},close(){}})
    await new Promise(r=>setImmediate(r))
    if(how==='virtual')close();else voice.dispose()
    await new Promise(r=>setImmediate(r))
    assert.equal(cleanup,1);assert.equal(operations.filter(op=>op.method==='synthesize').length,1)
    assert.throws(()=>voice.openSegment(id,1,16,{sendBinary(){},close(){}}))
    voice.dispose()
  }
})
