import { AsyncLocalStorage } from 'node:async_hooks'
import type { HostContext } from './dsh-host-context.js'
import type { DshSessionAddress } from './dsh-session-address.js'
import { resolveExactArrayProjection } from './dsh-subagent-projection.js'

type Row = Record<string, any>
type ResolveAddress = (id: string) => Promise<DshSessionAddress>

function descriptor(ctx: HostContext, method: string): Row | undefined {
  return (ctx.get?.('typert') as Row | undefined)?.local?.get?.(method)
}

export function mobileSessionCapabilities(ctx: HostContext) {
  const features = []
  if (descriptor(ctx, 'workspace/archiveAllSessions')) features.push({ id: 'workspace.archive-all', version: 2 })
  if (descriptor(ctx, 'subagents/selectModelByUser')) features.push({ id: 'session.child-model', version: 1 })
  if (supportsSideFork(ctx)) features.push({ id: 'session.side', version: 1 })
  return features
}

export function supportsSideFork(ctx: HostContext): boolean {
  if (descriptor(ctx, 'sidechat/fork')) return true
  try {
    const codec = descriptor(ctx, 'session/fork')?.parameters?.find((p: Row) => p.wire === 'request')?.codec
    const schema = typeof codec?.create === 'function' ? codec.create() : codec?.schema
    return schema?.safeParse?.({sessionId: 'sample', origin: 'side'})?.data?.origin === 'side'
  } catch { return false }
}

/** Preserve the ordinary selectModel overload. Only resolve the catalog for an
 * explicitly targeted child, and let DSH own authorization and persistence. */
export async function selectMobileChildModel(ctx: HostContext, gateway: Row, request: Row, resolveAddress: ResolveAddress) {
  const {childSessionId, provider, model, reasoningEffort} = request.args.request
  const child = await resolveAddress(childSessionId)
  if (child.kind !== 'subagent' || child.mode !== 'continuable' || !descriptor(ctx, 'subagents/selectModelByUser'))
    throw new Error('此节点或子代理不支持切换模型')
  request.signal?.throwIfAborted()
  const result = await gateway.invoke({...request, namespace: 'subagents', method: 'selectModelByUser',
    args: {request: {childSessionId: child.childSessionId, provider, model, ...(reasoningEffort === undefined ? {} : {reasoningEffort})}}})
  if (result?.selected?.provider !== provider || result?.selected?.model !== model
    || (reasoningEffort !== undefined && result.selected.reasoningEffort !== reasoningEffort))
    throw Object.assign(new Error('子代理模型保存结果尚未确认，请重新查看当前模型'), {code:'subagent/model-selection-unconfirmed'})
  return result
}

export async function interruptMobileChild(ctx: HostContext, gateway: Row, request: Row, resolveAddress: ResolveAddress) {
  if (!descriptor(ctx, 'subagents/interruptByUser')) return gateway.invoke(request)
  const {childSessionId, parentSessionId, mode} = request.args
  const child = await resolveAddress(childSessionId)
  if (child.kind !== 'subagent' || child.parentSessionId !== parentSessionId || child.mode !== 'continuable' || mode !== child.mode) {
    throw new Error('子会话与当前父会话不匹配，未停止任务。请刷新后重试。')
  }
  request.signal?.throwIfAborted()
  return gateway.invoke({...request, method: 'interruptByUser', args: {childSessionId}})
}

/** Undefined means keep the original ordinary Session prompt. No trial writes. */
export async function promptMobileChild(ctx: HostContext, gateway: Row, request: Row, resolveAddress: ResolveAddress) {
  const method = descriptor(ctx, 'subagents/prompt')
  if (!method) return
  const prompt = request.args.request
  const live = (ctx.get('sessions') as Row | undefined)?.get?.(prompt.sessionId)
  // A cold header is sufficient; stat neither acquires a writer nor replays history.
  const persistence = ctx.get('sessionPersistence') as Row | undefined
  const header = live?.header ?? (await persistence?.stat?.(prompt.sessionId, {signal: request.signal}))?.header
  if (header?.origin !== 'subagent') return
  const child = await resolveAddress(prompt.sessionId)
  if (child.kind !== 'subagent' || child.mode !== 'continuable') throw new Error('此子代理不支持续聊。')
  if (!['queue', 'steer'].includes(prompt.mode) || !Array.isArray(prompt.content) || !prompt.content.length
    || prompt.content.some((part: Row) => !['text', 'image'].includes(part?.type))) {
    throw new Error('子代理续聊支持文字和图片，请检查消息内容。')
  }
  const native = {
    requestId: prompt.requestId, childSessionId: child.childSessionId, delivery: prompt.mode, content: prompt.content,
    ...(prompt.clientTimeZone === undefined ? {} : {clientTimeZone: prompt.clientTimeZone}),
  }
  // Earlier Hosts require both address fields. Inspect the running codec;
  // permissive codecs that strip the old fields get only the modern payload.
  const codec = method.parameters?.find((p: Row) => p.wire === 'request')?.codec
  const schema = typeof codec?.create === 'function' ? codec.create() : codec?.schema
  const addressed = {...native, parentSessionId: child.parentSessionId, mode: child.mode}
  const decoded = schema?.safeParse(addressed)
  const legacy = decoded?.success && decoded.data?.parentSessionId === child.parentSessionId && decoded.data?.mode === child.mode
  if (!legacy && !schema?.safeParse(native)?.success) throw new Error('子代理续聊接口暂不可用，请刷新后重试。')
  request.signal?.throwIfAborted()
  const receipt = await gateway.invoke({...request, namespace: 'subagents', method: 'prompt', args: {request: legacy ? addressed : native}})
  if (typeof receipt?.messageId !== 'string' || !receipt.messageId) throw new Error('未收到子代理的消息回执，请查看会话记录。')
  return {accepted: true}
}

async function checkArchiveWorktree(ctx: HostContext, gateway: Row, request: Row, sessionId: string) {
  const projection = await gateway.invoke({...request, namespace: 'session', method: 'projections', args: {request: {sessionId}}})
  const exact = await resolveExactArrayProjection(ctx, sessionId, projection, request.signal, 'worktree')
  const entries = exact?.values?.worktree
  if (exact?.kind !== 'sequenced' || !Number.isSafeInteger(exact.asOfSeq) || exact.asOfSeq < -1
    || !Array.isArray(entries) || entries.some(entry => typeof entry?.owned !== 'boolean')) {
    throw Object.assign(new Error('无法确认工作树归属，请在电脑端核对后归档。'), { code: 'adapter/worktree-projection-unavailable' })
  }
  if (entries.some(entry => entry.owned)) {
    throw Object.assign(new Error('此会话创建过 Git 工作树，归档可能清理检出目录。请在电脑端确认后归档。'), {
      code: 'adapter/worktree-archive-confirmation-required',
    })
  }
  request.signal?.throwIfAborted()
}

const archiveRequest = new AsyncLocalStorage<symbol>()
type ActivityContext = HostContext & {
  on(name: 'workspace/session-activity', listener: (input: { sessionId: string }, next: () => Promise<unknown>) => Promise<unknown>, options: { prepend: true }): () => void
}

export async function archiveMobileSession(ctx: HostContext, gateway: Row, request: Row) {
  if (typeof (ctx.get('worktrees') as Row | undefined)?.cleanupOf !== 'function') return gateway.invoke(request)
  if (request.method === 'archiveAllSessions') {
    // The registry determines the members inside its serialized operation. A
    // directory read before invoke could miss a member queued by another peer.
    const scope = ctx as ActivityContext
    if (typeof scope.on !== 'function') throw Object.assign(new Error('无法确认工作树归属，请在电脑端核对后归档。'), { code: 'adapter/worktree-projection-unavailable' })
    const token = Symbol()
    const dispose = scope.on('workspace/session-activity', async ({ sessionId }, next) => {
      if (archiveRequest.getStore() === token) await checkArchiveWorktree(ctx, gateway, request, sessionId)
      return next()
    }, { prepend: true })
    try {
      return await archiveRequest.run(token, () => gateway.invoke(request))
    } finally {
      dispose()
    }
  }
  await checkArchiveWorktree(ctx, gateway, request, request.args?.request?.sessionId)
  // The released phone archives idle sessions. Do not let a forced archive
  // stop an in-flight checkout after the ownership snapshot was read.
  if (request.args.request.stopActivity === true) {
    return gateway.invoke({...request, args: {...request.args, request: {...request.args.request, stopActivity: false}}})
  }
  return gateway.invoke(request)
}
