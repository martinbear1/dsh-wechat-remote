import assert from 'node:assert/strict'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { AgentResourcesService, resourcePresentation } from '../lib/agent-resources.js'
import { folderForPath, folderNames } from '../lib/resource-folders.js'
{
  const current=path.resolve('fixture-a'), inside=path.join(current,'notes')
  const peer=path.resolve('fixture-b','notes'), same=path.resolve('fixture-c','notes')
  const folders=[current,peer,same,inside].map(root => ({root,environment:'env'}))
  assert.deepEqual([...folderNames(folders).values()],['fixture-a',path.join('fixture-b','notes'),path.join('fixture-c','notes'),path.join('fixture-a','notes')])
  assert.equal(folderForPath(folders,path.join(inside,'report.txt'))?.root,inside)
  assert.equal(folderForPath(folders,path.join(current+'-other','report.txt')),undefined)
}
const data=Buffer.alloc(400000,42), signal=new AbortController().signal
let changed=false, uploads=0,reportedBytes=data.length,redirect=false
const service=new AgentResourcesService(new Context(), {async invoke(method,args) {
  assert.equal(args.workspaceFileScopeId,'s')
  if (method==='list') {
    if (args.path.includes('..') || args.path.startsWith('/outside')) throw Error('outside workspace')
    return {path:'',entries:[{name:'测试.xlsx',type:'file',size:data.length},{name:'folder',type:'directory'}]}
  }
  if(method==='stat') return {version:'v1',bytes:reportedBytes,absolutePath:redirect?'/outside/secret':'/work/测试.xlsx'}
  if(method==='readBytes') return {absolutePath:'/work/测试.xlsx',version:changed?'v2':'v1',offset:args.range.offset,data:data.subarray(args.range.offset,args.range.offset+args.range.length).toString('base64')}
}, async store(bytes) {uploads++;assert.deepEqual(Buffer.from(bytes),data);return {contentKind:'artifact'}}})
for(const method of ['capabilities','list','resolve','prepare','chunk','release']) {
  const original=service[method].bind(service)
  service[method]=async(...args)=>{const r=await original(...args);return {...r,value:r.valueJson?JSON.parse(r.valueJson):undefined}}
}
assert.equal((await service.capabilities({scope:'s'},signal)).value.schema,'agent.resources.v1')
const file=(await service.resolve({scope:'s',reference:'测试.xlsx'},signal)).value
assert(file.id)
assert.equal((await service.resolve({scope:'s',reference:'../secret'},signal)).ok,false)
assert.equal((await service.prepare({scope:'another',id:file.id,delivery:'chunks'},signal)).ok,false)
assert.equal((await service.prepare({scope:'s',id:file.id+'x',delivery:'chunks'},signal)).ok,false)
assert.equal((await service.resolve({scope:'s',reference:'dsh-resource://file/session/other/file.xlsx'},signal)).ok,false)
const prepared=await service.prepare({scope:'s',id:file.id,delivery:'chunks'},signal)
assert(prepared.ok,JSON.stringify(prepared))
const chunks=[]
for(let offset=0;offset<data.length;offset+=prepared.value.chunkBytes) {
 const r=await service.chunk({scope:'s',transferId:prepared.value.transferId,offset},signal)
 assert(r.ok);chunks.push(Buffer.from(r.value.data,'base64'))
}
assert.deepEqual(Buffer.concat(chunks),data)
assert.equal((await service.chunk({scope:'other',transferId:prepared.value.transferId,offset:0},signal)).ok,false)
assert.equal((await service.chunk({scope:'s',transferId:prepared.value.transferId,offset:1},signal)).ok,false)
await service.release({scope:'s',transferId:prepared.value.transferId})
assert.equal((await service.chunk({scope:'s',transferId:prepared.value.transferId,offset:0},signal)).ok,false)
assert.equal((await service.prepare({scope:'s',id:file.id,delivery:'object'},signal)).value.delivery,'object')
assert.equal(uploads,1)
const unavailableService=new AgentResourcesService(new Context(),{async invoke(method,args) {
  if(method==='list')return {path:'',entries:[{name:'offline.txt',type:'file',size:1}]}
  if(method==='stat')return {version:'v1',bytes:1,absolutePath:'/work/offline.txt'}
  if(method==='readBytes')return {absolutePath:'/work/offline.txt',version:'v1',offset:0,data:'YQ=='}
},async store(){const error=Error('当前电脑网络或 VPN 无法访问文件存储，请调整 VPN 分流或切换网络后重试');error.code='object_backend_unavailable';throw error}})
const unavailableFile=JSON.parse((await unavailableService.resolve({scope:'s',reference:'offline.txt'},signal)).valueJson)
const unavailable=await unavailableService.prepare({scope:'s',id:unavailableFile.id,delivery:'object'},signal)
assert.equal(unavailable.ok,false)
assert.equal(unavailable.error.code,'object_backend_unavailable')
assert.match(unavailable.error.message,/VPN/)
changed=true
assert.equal((await service.prepare({scope:'s',id:file.id,delivery:'object'},signal)).ok,false)
assert.equal(uploads,1,'changed file cannot be uploaded')
changed=false;reportedBytes=21*1024*1024
assert.equal((await service.prepare({scope:'s',id:file.id,delivery:'chunks'},signal)).ok,false,'oversize rejected before allocation')
reportedBytes=data.length;redirect=true
assert.equal((await service.prepare({scope:'s',id:file.id,delivery:'object'},signal)).ok,false,'canonical parent moved outside workspace')
redirect=false
const aborted=new AbortController();aborted.abort()
assert.equal((await service.prepare({scope:'s',id:file.id,delivery:'chunks'},aborted.signal)).ok,false)
const paged=new AgentResourcesService(new Context(),{async invoke(){return {path:'',entries:Array.from({length:250},(_,i)=>({name:'file-'+String(i).padStart(3,'0')+'.txt',type:'file',size:1}))}}})
const first=JSON.parse((await paged.list({scope:'s'},signal)).valueJson)
const second=JSON.parse((await paged.list({scope:'s',directoryId:first.directoryId,cursor:first.nextCursor},signal)).valueJson)
assert.equal(first.entries.length,100);assert.equal(second.entries.length,100);assert.notEqual(first.entries[0].name,second.entries[0].name)
assert.equal(resourcePresentation({type:'deliverables/presented',data:{turn:2,files:[{path:'a.pdf'}]}}).files[0].reference,'a.pdf')
console.log('agent resources: capabilities, references, scope/MAC, immutable chunks, object handoff, changed-file rejection passed')

// Multiple bindings can use identical absolute paths on different hosts. The
// endpoint must preserve host identity in browsing, link resolution and bytes.
{
  const ctx = new Context()
  const root = '/project', hostId = 'lab+Linux'
  const local = {rootDir:root,host:{kind:'local'}}
  const remote = {rootDir:root,host:{kind:'exec-host',id:hostId}}
  let bindings = [local,remote]
  ctx.reflect.provide('workspaceFiles',{scopeOf:async () => ({roots:[local]})})
  ctx.reflect.provide('typert',{
    local:{get:()=>({parameters:[{wire:'location'}]})},
    lookups:{get:key => key === 'workspaceFileScope' ? {resolve:async () => ({roots:bindings})} : undefined},
  })
  const filename = 'report #1?.txt'
  const session = 's'
  const filePath = root+'/'+filename
  const adapter = new AgentResourcesService(ctx,{async invoke(method,args) {
    assert.equal(args.workspaceFileScopeId,session)
    assert.equal('path' in args,false)
    const location = args.location
    const tag = location.hostId === hostId ? 'remote' : 'local'
    assert(bindings.some(b => b.host.id === location.hostId))
    if (method === 'list') {
      assert.equal(location.path,root)
      return {path:'',entries:[{name:filename,type:'file',size:tag.length}]}
    }
    assert.equal(location.path,filePath)
    const metadata = {version:'1',absolutePath:filePath,bytes:tag.length}
    if (method === 'stat') return metadata
    assert.equal(method,'readBytes')
    return {...metadata,offset:0,data:Buffer.from(tag)}
  }})
  async function get(method,request) {
    const result = await adapter[method]({scope:session,...request},signal)
    assert(result.ok,JSON.stringify(result));return JSON.parse(result.valueJson)
  }
  async function contents(id) {
    const {transferId} = await get('prepare',{id,delivery:'chunks'})
    const {data} = await get('chunk',{transferId,offset:0})
    await adapter.release({scope:session,transferId})
    return Buffer.from(data,'base64').toString()
  }
  const menu = await get('list',{})
  assert.equal(menu.entries.length,2)
  for (const [position,tag] of ['local','remote'].entries()) {
    const dir = await get('list',{directoryId:menu.entries[position].id})
    assert.equal(await contents(dir.entries[0].id),tag)
  }
  const address = 'dsh-resource://file/session/s//project/'+encodeURIComponent(filename)
  const remoteFile = await get('resolve',{reference:address+'?host='+encodeURIComponent(hostId)+'#L1'})
  assert.equal(await contents(remoteFile.id),'remote')
  assert.equal(await contents((await get('resolve',{reference:address})).id),'local')
  bindings = [remote]
  assert(!(await adapter.resolve({scope:session,reference:address},signal)).ok)
  assert.equal(await contents((await get('resolve',{reference:filename})).id),'remote')
  bindings = [local]
  assert(!(await adapter.prepare({scope:session,id:remoteFile.id,delivery:'chunks'},signal)).ok)
  assert(!(await adapter.resolve({scope:session,reference:address+'?host=other'},signal)).ok)
  await ctx.fiber.dispose()
}

{
  const ctx = new Context()
  ctx.reflect.provide('workspaceFiles',{scopeOf:() => assert.fail('duplicate legacy scope resolution')})
  ctx.reflect.provide('typert',{local:{get:()=>({parameters:[{wire:'path'}]})}})
  const adapter = new AgentResourcesService(ctx,{async invoke(method,args) {
    assert.equal(method,'list');assert.equal(args.path,'.')
    return {path:'',entries:[]}
  }})
  assert((await adapter.list({scope:'s'},signal)).ok)
  await ctx.fiber.dispose()
}
