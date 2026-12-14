import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { timelineReports } from '../lib/dsh-timeline-reports.js'

const reports = Array.from({length:16}, (_,n) => ({ id:'report-' + n, level:0, start:1000+n, end:2000+n, policy:'hour',
  children:n===15 ? ['report-2','report-1'] : [],source:'model',toolCount:1,covered:1,contextSeq:1,
  summary:{progress:['进展 ' + n],uncertainties:['核查'],userActions:['确认']} }))
const view = {trees:[],annotations:[],activeTreeId:null,reports,error:null}
const read = (query, data=view) => timelineReports({invoke(args) {
  assert.equal(args.namespace, 'session'); assert.equal(args.method, 'projections')
  assert.deepEqual(args.args,{request:{sessionId:'own-session'}})
  return {kind:'sequenced',asOfSeq:40,values:{timeline:data}}
}}, {sessionId:'own-session',...query},new AbortController().signal)
test('summary pages, drill-down and missing cursors use the native report ids',async()=>{
  const first=await read({}); assert.equal(first.items.length,12);assert.equal(first.report,null)
  const next=await read({before:first.next});assert.equal(next.items.length,4);assert.equal(next.next,undefined)
  assert.equal(new Set([...first.items,...next.items].map(x=>x.id)).size,16)
  const detail=await read({report:'report-15'})
  assert.deepEqual(detail.items.map(x=>x.id),['report-2','report-1'])
  assert.deepEqual(detail.report.userActions,['确认'])
  await assert.rejects(read({report:'absent'}));await assert.rejects(read({before:'absent'}))
  await assert.rejects(read({},{}))
})
test('projection cache hints never appear as completed reports',async()=>{
  await assert.rejects(timelineReports({invoke:()=>({kind:'migration-required',values:{timeline:view}})}, {sessionId:'own-session'},new AbortController().signal))
})
test('fixture validates with the projection registered by the installed official Timeline', {skip:!process.env.HARNESS_TIMELINE_ANCHOR}, async()=>{
  const req=createRequire(process.env.HARNESS_TIMELINE_ANCHOR)
  const timeline=await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-timeline')))
  let projection
  const captured=Error('registered')
  await assert.rejects(timeline.apply({get:()=>undefined,sessionProjections:{register(def){projection=def;throw captured}}},{}), e=>e===captured)
  assert.equal(projection.key,'timeline')
  const official=projection.wire.viewSchema.parse(view)
  assert.deepEqual((await read({report:'report-15'},official)).report.progress,['进展 15'])
})

test('tree pages preserve native siblings and use weighted leaf progress',async()=>{
  const task=(id,parent,status,timeShare)=>({id,parent,title:id,status,timeShare,done:[0,1]})
  const tasks=[task('root',null,'pending',1),task('a','root','done',3),task('b','root','blocked',1),task('retired','root','retired',7)]
  const trees=[{id:'tree',title:'示例',tasks}]
  const get=query=>read({section:'trees',...query},{...view,activeTreeId:'tree',trees})
  assert.equal((await get({})).items[0].active,true)
  const root=await get({tree:'tree'})
  assert.equal(root.items[0].percent,75);assert.equal(root.items[0].status,'blocked')
  assert.deepEqual((await get({tree:'tree',task:'root'})).items.map(row=>row.id),['a','b'])
  await assert.rejects(get({tree:'absent',task:'a'}))
  await assert.rejects(get({tree:'tree',task:'retired'}))
})

test('missing report times stay absent on the wire and dated rows sort first', async () => {
  const rows = [
    {id:'unknown', start:null, end:null},
    {id:'dated', start:'1000', end:2000},
  ]
  const page = JSON.parse(JSON.stringify(await read({}, {...view, reports:rows})))
  assert.deepEqual(page.items.map(row => row.id), ['dated','unknown'])
  assert.equal(page.items[0].start, 1000)
  assert.equal('start' in page.items[1], false)
  assert.equal('end' in page.items[1], false)
})
