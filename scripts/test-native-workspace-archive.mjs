// Opt-in integration with the installed DSH SDK. Only in-memory registry state is written.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const use = createRequire(path.resolve(process.env.HARNESS_DSH_ROOT, 'package.json'))
const { Context } = await import(pathToFileURL(use.resolve('@deepseek-ai/cordis')))
const { WorkspaceRegistry, WorkspaceActiveSessionsError } = await import(pathToFileURL(use.resolve('@deepseek-ai/dsh-workspace')))
const { invokeHostRemote } = await import(process.env.HARNESS_PLUGIN_LIB
  ? pathToFileURL(path.resolve(process.env.HARNESS_PLUGIN_LIB, 'dsh-host-contract.js')) : '../lib/dsh-host-contract.js')
const events = new Context()
const followups = [], writes = [], checked = []
const owned = new Set(['creator'])
const members = ['ordinary']
const groups = new Map([['mobile', { sessionIds: members }], ['desktop', { sessionIds: ['creator'] }]])
let registryState, busy, invalid, started, resume, hold
const registry = {
  entities: groups, ctx: events, requireState: () => registryState,
  enqueueOperation: async operation => { if (hold) { hold = false; started(); await resume.promise } return operation() },
  setState: async state => { writes.push(state); registryState = state },
  admitArchiveFollowUp: async id => { followups.push(id) },
}
events.on('workspace/session-activity', ({ sessionId }, next) => sessionId === busy ? [{ kind: 'turn' }] : next())
const services = { worktrees: { cleanupOf() { assert.fail('cleanup observation must not start') } } }
const ctx = { get: key => services[key], on: (...args) => events.on(...args) }
const signal = new AbortController().signal
const peer = { signal, interactions: 'none', dispose() { assert.fail('borrowed peer') } }
const gateway = { async invoke(request) {
  assert.equal(request.peer, peer)
  if (request.namespace === 'session' && request.method === 'projections') {
    const id = request.args.request.sessionId
    checked.push(id)
    return { kind: 'sequenced', asOfSeq: 1, values: { worktree: id === invalid ? null : [{ owned: owned.has(id) }] } }
  }
  assert.equal(request.namespace + '/' + request.method, 'workspace/archiveAllSessions')
  return WorkspaceRegistry.prototype.archiveAllSessions.call(registry, request.args.request.workspaceId)
} }
const archive = () => invokeHostRemote(ctx, gateway, { namespace: 'workspace', method: 'archiveAllSessions',
  args: { request: { workspaceId: 'mobile' } }, signal, peer })
function reset() {
  members.splice(0, members.length, 'ordinary')
  checked.length = writes.length = followups.length = 0
  busy = invalid = undefined
  registryState = { archivedSessionIds: [], pinnedSessionIds: ['ordinary'] }
}
reset()
assert.deepEqual(await archive(), ['ordinary'])
assert.deepEqual(checked, ['ordinary'])
assert.deepEqual(registryState.pinnedSessionIds, [])
assert.equal(writes.length, 1)
assert.deepEqual(await archive(), [])
assert.equal(writes.length, 1)
reset()
members.push('creator')
await assert.rejects(archive, { code: 'adapter/worktree-archive-confirmation-required' })
assert.equal(writes.length, 0)
assert.equal(followups.length, 0)
reset()
invalid = 'ordinary'
await assert.rejects(archive, { code: 'adapter/worktree-projection-unavailable' })
assert.equal(writes.length, 0)
reset()
busy = 'ordinary'
await assert.rejects(archive, WorkspaceActiveSessionsError)
assert.equal(writes.length, 0)
reset()
const waiting = Promise.withResolvers()
started = waiting.resolve
resume = Promise.withResolvers()
hold = true
const mobile = archive()
await waiting.promise
members.push('creator')
// A simultaneous native call runs with its own async context and keeps its normal policy.
assert.deepEqual(await WorkspaceRegistry.prototype.archiveAllSessions.call(registry, 'desktop'), ['creator'])
assert.deepEqual(checked, [])
registryState = { archivedSessionIds: [], pinnedSessionIds: [] }
writes.length = followups.length = 0
resume.resolve()
await assert.rejects(mobile, { code: 'adapter/worktree-archive-confirmation-required' })
assert.deepEqual(checked, ['ordinary', 'creator'])
assert.equal(writes.length, 0)
assert.equal(followups.length, 0)
reset()
delete services.worktrees
members.push('creator')
assert.deepEqual(await archive(), members)
assert.deepEqual(checked, [])
assert.equal(writes.length, 1)
console.log('PASS native Alpha4 registry and Cordis: ordinary, repeat, owned, unknown, busy, late membership, concurrent desktop and no-worktree provider.')
