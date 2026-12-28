/** Native service-bound official-page contracts; no network, live profile, model or OS operations. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'plugin-presentation-'))
const out=path.join(dir,'adapter.mjs')
await build({entryPoints:['src/plugin-manager/native.ts'],outfile:out,bundle:true,platform:'node',format:'esm'})
const {NativePluginManager}=await import(pathToFileURL(out).href)
process.on('exit',()=>{assert.equal(path.dirname(dir),os.tmpdir());assert(path.basename(dir).startsWith('plugin-presentation-'));fs.rmSync(dir,{recursive:true,force:true})})
const str={type:'string'},bool={type:'boolean'},num={type:'number'},routes={type:'array',inner:{type:'object',dict:{provider:str,model:str}}}
const schemas={subagent:{maxDepth:num,maxActiveSubagents:num},'subagent-model-selection-settings':{enabled:bool,allowedModels:routes},'web-search-deepseek':{apiKeyEnv:str,baseURL:str,maxUses:num},'web-deepseek-api':{apiKeyEnv:str,baseURL:str,count:num},web:{searchProvider:str,fetchProvider:str},'cot-translation':{provider:str,targetLanguage:str},'agent-preset-registry':{selectedDefault:str}}
function fixture(kind='subagent'){
 const calls=[],values={subagent:{maxDepth:1,maxActiveSubagents:8},'subagent-model-selection-settings':{enabled:false,allowedModels:[{provider:'old',model:'saved'}]},'web-search-deepseek':{apiKeyEnv:'MESSAGES_KEY',baseURL:'https://messages.invalid',maxUses:5},'web-deepseek-api':{apiKeyEnv:'SEARCH_KEY',baseURL:'https://tools.invalid',count:10},web:{searchProvider:'deepseek-official',fetchProvider:'http'},'cot-translation':{provider:'bing',targetLanguage:'auto'},'agent-preset-registry':{selectedDefault:'standard'}}
 const revisions=Object.fromEntries(Object.keys(values).map(ns=>[ns,1])),views=Object.keys(values).map(ns=>({ns,revision:1,applies:'live',schema:{type:'object',dict:schemas[ns]},autoGenerate:false,value:values[ns],base:structuredClone(values[ns]),secrets:[]}))
 const plugins=Object.keys(values).map(ns=>({entryId:ns,patchId:ns,moduleName:'@deepseek-ai/dsh-'+ns,enabled:true,fiberPhase:'active'}))
 const companions={subagent:'subagent','web-search':'web-search','agent-loop':'agent-loop',shell:'shell'}
 if(companions[kind])plugins.push({entryId:'companion',moduleName:'@deepseek-ai/dsh-client-ui-settings-'+companions[kind],enabled:true,fiberPhase:'active'})
 const bundleNames={'read-aloud':'@deepseek-ai/dsh-read-aloud-bundle',translation:'@deepseek-ai/dsh-experimental-cot-translation-bundle',speech:'@deepseek-ai/dsh-experimental-voice-input-bundle',cua:'@deepseek-ai/dsh-cua-bundle'}
 const bundles=bundleNames[kind]?[{name:bundleNames[kind],enabled:true,official:true,installed:true,rows:plugins.map(p=>({entryId:p.entryId})),overrides:[]}]:[]
 const manager={listPlugins:()=>plugins,listBundles:()=>bundles,setPluginEnabled(){},setBundleEnabled(){}}
 let hook
 const settings={writable:true,describe:opts=>{assert.equal(opts.redactSecrets,true);return views.map(v=>({...v,revision:revisions[v.ns]}))},mutate:async(ns,ops,expected)=>{if(hook)await hook(ns,ops);if(expected!==revisions[ns])throw Object.assign(Error('native conflict'),{code:'SETTINGS_CONFLICT'});calls.push(['mutate',ns,structuredClone(ops)]);for(const op of ops)values[ns][op.path[0]]=op.op==='unset'?views.find(v=>v.ns===ns).base[op.path[0]]:structuredClone(op.value);revisions[ns]++}}
 const speech={selection:{providerId:'local',language:'auto'},providers:[{id:'local',name:'Local',location:'host-local',languages:['auto','zh'],downloadSources:['https://models.invalid'],preparation:{phase:'unprepared'}},{id:'cloud',name:'Cloud',location:'cloud',languages:['auto','en'],preparation:{phase:'ready'}}]}
 const services={pluginManager:manager,settings,
 sessionController:{modelCatalog:async()=>({groups:[{id:'provider',name:'Provider',models:[{id:'model',name:'Model'}]}],failures:[]})},
 credentialsController:{describe:async refs=>Object.fromEntries(refs.map(ref=>[ref,{configured:true,writable:true}])),set:async(ref,value)=>{calls.push(['credential',ref,value])}},
 cotTranslation:{limits:async()=>({availableProviders:['bing','google']})},
 speechController:{catalog:()=>speech,configure:async patch=>{Object.assign(speech.selection,patch);calls.push(['configure',patch])},prepare:async(...args)=>calls.push(['prepare',...args]),cancelPreparation:async id=>calls.push(['cancel',id])},
 cuaAccess:{ptcConfiguration:()=>({persistent:false,writable:true}),enablePersistentPtc:async()=>calls.push(['persistent']),systemStatus:async()=>({accessibility:true,screenRecording:false,helper:{path:'PRIVATE_PATH'}}),applications:async()=>({allowedApps:[{id:'allowed',name:'Allowed',executablePath:'PRIVATE_PATH'}],blockedApps:[{id:'blocked',name:'Blocked'}],persistentAvailable:true}),revoke:async id=>calls.push(['revoke',id]),retryApproval:async id=>calls.push(['retry',id])}}
 const adapter=new NativePluginManager({get:name=>services[name]}),id=bundleNames[kind]?'bundle:'+bundleNames[kind]:'plugin:'+(kind==='web-search'?'web-search-deepseek':'subagent'),call=(action,input={})=>adapter.control(action,{id,...input},new AbortController().signal)
 return{call,services,settings,calls,values,revisions,views,plugins,bundles,speech,setHook:f=>hook=f}
}
const change=(ns,ops,expectedRevision=1)=>({ns,ops,expectedRevision}),set=(path,value)=>({op:'set',path:[path],value})
test('native subagent copy, grouped models and unavailable saved routes are faithfully projected',async()=>{const f=fixture(),p=(await f.call('detail')).presentation;assert.equal(p.id,'subagent');assert.equal(p.fields.find(x=>x.path[0]==='maxActiveSubagents').title,'子智能体并行数量上限');assert(p.models.candidates.some(x=>x.selected&&!x.available));assert(p.models.candidates.some(x=>x.available&&!x.selected));assert.equal((await f.call('status')).capabilities.pageConfig,true)})
test('one page saves exact routes then limits; disabling retains prior routes',async()=>{const f=fixture();let r=await f.call('write-page',{sections:[change('subagent',[set('maxActiveSubagents',12)]),change('subagent-model-selection-settings',[set('enabled',true),set('allowedModels',[{provider:'provider',model:'model'}])])]});assert.deepEqual(r.appliedNamespaces,['subagent-model-selection-settings','subagent']);assert.equal(r.application,'applied');r=await f.call('write-page',{sections:[change('subagent-model-selection-settings',[set('enabled',false)],2)]});assert.equal(r.application,'applied');assert.deepEqual(f.values['subagent-model-selection-settings'].allowedModels,[{provider:'provider',model:'model'}])})
for(const [name,ops]of[['empty enabled',[set('enabled',true),set('allowedModels',[])]],['unknown route',[set('allowedModels',[{provider:'evil',model:'unknown'}])]],['route payload extra',[set('allowedModels',[{provider:'provider',model:'model',secret:'bad'}])]],['duplicates',[set('allowedModels',[{provider:'provider',model:'model'},{provider:'provider',model:'model'}])]]])test('reject model '+name+' without partial writes',async()=>{const f=fixture(),r=await f.call('write-page',{sections:[change('subagent',[set('maxDepth',2)]),change('subagent-model-selection-settings',ops)]});assert.equal(r.application,'failed');assert.equal(f.calls.length,0)})
test('whole page validates stale second namespace before first mutation',async()=>{const f=fixture();f.revisions.subagent++;const r=await f.call('write-page',{sections:[change('subagent-model-selection-settings',[set('enabled',false)]),change('subagent',[set('maxDepth',2)])]});assert.equal(r.error.code,'settings_conflict');assert.deepEqual(r.appliedNamespaces,[]);assert.equal(f.calls.length,0)})
test('native mid-save race reports only committed groups without rollback',async()=>{const f=fixture();f.setHook(ns=>{if(ns==='subagent')f.revisions.subagent++});const r=await f.call('write-page',{sections:[change('subagent-model-selection-settings',[set('enabled',false)]),change('subagent',[set('maxDepth',2)])]});assert.equal(r.application,'partial');assert.deepEqual(r.appliedNamespaces,['subagent-model-selection-settings']);assert.equal(r.failedNamespace,'subagent');assert.equal(r.error.code,'settings_conflict');assert.equal(f.values.subagent.maxDepth,1)})
for(const mode of ['root-secret','root-disabled','declared-secret'])test('special model paths respect '+mode+' native schema protection',async()=>{const f=fixture(),v=f.views.find(v=>v.ns==='subagent-model-selection-settings');if(mode==='declared-secret')v.secrets=[{path:['allowedModels'],set:true}];else v.schema={...v.schema,meta:mode==='root-secret'?{role:'secret'}:{disabled:true}};assert.equal((await f.call('detail')).presentation.models,undefined);const r=await f.call('write-page',{sections:[change(v.ns,[set('allowedModels',[])])]});assert.equal(r.application,'failed');assert.equal(f.calls.length,0)})
test('integer UI constraints enforced in backend, not only in mobile fields',async()=>{const f=fixture();for(const val of [-1,1.5]){const r=await f.call('write-page',{sections:[change('subagent',[set('maxDepth',val)])]});assert.equal(r.application,'failed')}assert.equal(f.calls.length,0)})
test('web credentials use selected native reference and page ordering; never return secret',async()=>{const f=fixture('web-search'),d=await f.call('detail');assert(!JSON.stringify(d).includes('PRIVATE_SECRET'));const r=await f.call('write-page',{sections:[change('web',[set('searchProvider','deepseek-search-api'),set('fetchProvider','deepseek-fetch-api')]),change('web-deepseek-api',[set('count',15)])],credential:{value:'PRIVATE_SECRET',expectedRevision:d.presentation.credential.revision}});assert.equal(r.application,'applied');assert.deepEqual(r.appliedNamespaces,['web-deepseek-api','$credential','web']);assert.deepEqual(f.calls[1],['credential','SEARCH_KEY','PRIVATE_SECRET']);assert(!JSON.stringify(r).includes('PRIVATE_SECRET'))})
test('credential stale reference, malformed secret, arbitrary field and mismatched pair are rejected',async()=>{for(const mode of ['stale','blank','ref','pair']){const f=fixture('web-search'),d=await f.call('detail');if(mode==='stale')f.revisions.web++;const r=await f.call('write-page',{sections:mode==='ref'?[change('web-deepseek-api',[set('apiKeyEnv','ATTACK_KEY')])]:mode==='pair'?[change('web',[set('searchProvider','deepseek-search-api')])]:[],credential:{value:mode==='blank'?'':'SYNTHETIC',expectedRevision:d.presentation.credential.revision}});assert.equal(r.application,'failed');assert.equal(f.calls.length,0)}})
test('credential reference race after a successful namespace never writes to changed ref',async()=>{const f=fixture('web-search'),d=await f.call('detail');f.setHook(ns=>{if(ns==='web-search-deepseek')f.values['web-search-deepseek'].apiKeyEnv='OTHER_KEY'});const r=await f.call('write-page',{sections:[change('web-search-deepseek',[set('maxUses',6)])],credential:{value:'SYNTHETIC',expectedRevision:d.presentation.credential.revision}});assert.equal(r.application,'partial');assert.deepEqual(r.appliedNamespaces,['web-search-deepseek']);assert.equal(r.failedNamespace,'$credential');assert.equal(f.calls.length,1)})
test('translation offers the selected model only when advertised by the host',async()=>{
 const f=fixture('translation')
 f.services.cotTranslation.limits=async()=>({availableProviders:['bing','llm','unknown']})
 const page=(await f.call('detail')).presentation
 assert.deepEqual(page.fields.find(x=>x.path[0]==='provider').options.map(x=>x.value),['bing','llm'])
 assert(page.notices.some(value=>value.includes('所选')||value.includes('选择的模型')))
})
test('translation uses live eligibility and native language validation',async()=>{const f=fixture('translation'),p=(await f.call('detail')).presentation;assert.deepEqual(p.fields.find(x=>x.path[0]==='provider').options.map(x=>x.value),['bing','google']);for(const ops of [[set('provider','deepseek-official')],[set('targetLanguage','not language!')]]){assert.equal((await f.call('write-page',{sections:[change('cot-translation',ops)]})).application,'failed')}assert.equal(f.calls.length,0)})
test('disabled official bundles have no fabricated page or live service actions',async()=>{for(const kind of ['translation','speech','cua']){const f=fixture(kind);f.bundles[0].enabled=false;assert.equal((await f.call('detail')).presentation.saveMode,'none');await assert.rejects(f.call('official-action',{operation:'speech-configure',patch:{language:'zh'}}))}})
test('speech uses native immediate operations and exact supplied download candidates',async()=>{const f=fixture('speech');let s=(await f.call('detail')).presentation.speech;await f.call('official-action',{operation:'speech-configure',expectedRevision:s.revision,patch:{language:'zh'}});s=(await f.call('detail')).presentation.speech;await f.call('official-action',{operation:'speech-prepare',expectedRevision:s.revision,providerId:'local',downloadSource:'https://models.invalid'});assert.deepEqual(f.calls[1],['prepare','local',{downloadSource:'https://models.invalid'}]);await assert.rejects(f.call('official-action',{operation:'speech-prepare',expectedRevision:s.revision,providerId:'local',downloadSource:'https://evil.invalid'}),{code:'invalid_settings'});await assert.rejects(f.call('official-action',{operation:'speech-cancel',expectedRevision:s.revision,providerId:'cloud'}),{code:'operation_unavailable'})})
test('speech stale selection and unknown device fields fail closed; no microphone reconfiguration',async()=>{const f=fixture('speech'),s=(await f.call('detail')).presentation.speech;await assert.rejects(f.call('official-action',{operation:'speech-configure',expectedRevision:s.revision,patch:{deviceId:'microphone'}}),{code:'invalid_settings'});f.speech.selection.language='zh';await assert.rejects(f.call('official-action',{operation:'speech-configure',expectedRevision:s.revision,patch:{language:'auto'}}),{code:'settings_conflict'});assert.equal(f.calls.length,0)})
test('modern speech exposes native selection mode, filtered progress and unavailable reason; settings follow registered providers',async()=>{
  const f=fixture('speech')
  const control=(s,patch)=>f.call('official-action',{operation:'speech-configure',expectedRevision:s.revision,patch})
  const legacy=(await f.call('detail')).presentation.speech
  await assert.rejects(control(legacy,{providerId:'auto'}),{code:'invalid_settings'})
  f.speech.selection.mode='explicit'
  f.speech.providers[0].preparation.steps=[{kind:'check',status:'complete',path:'private'},{kind:'model',status:'running'}]
  f.speech.providers[1].preparation={phase:'unavailable',reason:'sign-in-required',token:'private'}
  const state=(await f.call('detail')).presentation.speech
  assert.equal(state.selection.mode,'explicit')
  assert.deepEqual(state.providers[0].preparation.steps,[{kind:'check',status:'complete'},{kind:'model',status:'running'}])
  assert.deepEqual(state.providers[1].preparation,{phase:'failed',unavailable:true})
  assert(!JSON.stringify(state).includes('private'))
  await control(state,{language:'en'})
  assert.deepEqual(f.calls.at(-1),['configure',{language:'en'}])
  const updated=(await f.call('detail')).presentation.speech
  await control(updated,{providerId:'auto'})
  assert.deepEqual(f.calls.at(-1),['configure',{providerId:'auto'}])
  const latest=(await f.call('detail')).presentation.speech
  await assert.rejects(f.call('official-action',{operation:'speech-prepare',expectedRevision:latest.revision,providerId:'cloud'}),{code:'operation_unavailable'})
})
test('CUA only allows native one-way explicit settings and currently listed application identities',async()=>{const f=fixture('cua');let c=(await f.call('detail')).presentation.cua;assert(!JSON.stringify(c).includes('PRIVATE_PATH'));await f.call('official-action',{operation:'cua-default-preset',confirm:true,expectedRevision:c.revision,presetRevision:1});assert.equal(f.values['agent-preset-registry'].selectedDefault,'ptc');c=(await f.call('detail')).presentation.cua;await f.call('official-action',{operation:'cua-persistent',confirm:true,expectedRevision:c.revision});await f.call('official-action',{operation:'cua-revoke',confirm:true,expectedRevision:c.revision,applicationId:'allowed'});await f.call('official-action',{operation:'cua-retry-approval',confirm:true,expectedRevision:c.revision,applicationId:'blocked'});await assert.rejects(f.call('official-action',{operation:'cua-revoke',confirm:true,expectedRevision:c.revision,applicationId:'unknown'}));await assert.rejects(f.call('official-action',{operation:'requestPermission',confirm:true,expectedRevision:c.revision}));assert.deepEqual(f.calls.map(c=>c[0]),['mutate','persistent','revoke','retry'])})
test('CUA requires explicit confirmation, writable preset and exact revision',async()=>{const f=fixture('cua'),c=(await f.call('detail')).presentation.cua;for(const input of [{},{confirm:true,expectedRevision:'old'},{confirm:true,expectedRevision:c.revision,presetRevision:0}])await assert.rejects(f.call('official-action',{operation:'cua-default-preset',...input}));assert.equal(f.calls.length,0)})
test('new page endpoint cannot access another namespace or self connection carrier',async()=>{const f=fixture(),r=await f.call('write-page',{sections:[change('web',[set('searchProvider','hijack')])]});assert.equal(r.application,'failed');assert.equal(f.calls.length,0)})
test('legacy write-config cannot enable an empty model policy; existing routes and disable remain compatible',async()=>{const f=fixture();f.values['subagent-model-selection-settings'].allowedModels=[];await assert.rejects(f.call('write-config',{ns:'subagent-model-selection-settings',expectedRevision:1,ops:[set('enabled',true)]}),{code:'invalid_settings'});assert.equal(f.calls.length,0);f.values['subagent-model-selection-settings'].allowedModels=[{provider:'old',model:'saved'}];await f.call('write-config',{ns:'subagent-model-selection-settings',expectedRevision:1,ops:[set('enabled',true)]});await f.call('write-config',{ns:'subagent-model-selection-settings',expectedRevision:2,ops:[set('enabled',false)]});assert.deepEqual(f.values['subagent-model-selection-settings'].allowedModels,[{provider:'old',model:'saved'}])})

test('read-aloud uses the same node voice for current status and later readings', async () => {
  const f = fixture('read-aloud'), writes = []
  let voice = 'stella'
  f.services.readAloud = {
    async *follow() { yield {state:'ready', synthesis:{voice,voices:['stella','tide','future']}} },
    async configure(selection) { writes.push(selection); voice = selection.voice },
  }
  const detail = async () => (await f.call('detail')).presentation.readAloud
  const before = await detail()
  assert.deepEqual(before.voices, ['stella','tide','future'])
  const change = (v, revision) => f.call('official-action',{operation:'read-aloud-voice',voice:v,expectedRevision:revision})
  await assert.rejects(change('invalid',before.revision))
  assert.equal((await change('stella',before.revision)).changed,false)
  await change('future',before.revision)
  assert.equal((await detail()).voice,'future')
  await assert.rejects(change('tide',before.revision))
  assert.deepEqual(writes,[{voice:'future'}])
  f.bundles[0].enabled=false
  assert.equal((await f.call('detail')).presentation.readAloud,undefined)
  await assert.rejects(change('tide',before.revision))
})

test('installed deployment model catalog supplies plugin selection on newer hosts',async()=>{
  const f=fixture()
  f.services.modelController={catalog:f.services.sessionController.modelCatalog}
  f.services.sessionController.modelCatalog=()=>{assert.fail('legacy catalog called')}
  const models=(await f.call('detail')).presentation.models
  assert.equal(models.status,'ready')
  assert(models.candidates.some(row=>row.provider==='provider' && row.model==='model' && row.available))
})
