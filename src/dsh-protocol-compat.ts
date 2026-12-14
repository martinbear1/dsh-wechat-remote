import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveDshSessionAddress } from './dsh-session-address.js'
import { withPresentationProjections } from './session-presentation.js'
import { openHostEvents, invokeHostRemote } from './dsh-host-contract.js'
import { withNativePeerStream } from './dsh-native-peer.js'
import { nativeAttachmentRequest } from './attachment-native.js'
import { modelIdentityFormat, presentModelCatalog, needsModelAliasResolution, resolveModelAlias, legacyModelSelection } from './legacy-model-identity.js'

type JsonRecord = Record<string, unknown>

export interface TypertGatewayLike {
  /** Public synchronous native metadata, not a session write or a guessed list. */
  readonly permissionCatalog?: () => unknown
  /** Native query snapshots do not promote a cold session into a writer. */
  readonly readSnapshot?: (address: Awaited<ReturnType<typeof resolveDshSessionAddress>>, maxMessages: number, signal: AbortSignal) => Promise<unknown>
  readonly canFollowSession?: (sessionId: string) => boolean
  readonly commandAttachmentField?: () => 'images' | 'submittedAttachments'
  readonly wireStream?: {
    open(endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>>
  }
  invoke(request: {
    readonly namespace: string
    readonly method: string
    readonly args: Readonly<JsonRecord>
    readonly signal?: AbortSignal
  }): Promise<unknown>
  stream(request: {
    readonly namespace: string
    readonly method: string
    readonly args: Readonly<JsonRecord>
    readonly signal?: AbortSignal
  }): Promise<AsyncIterable<unknown>>
}

export interface LegacyClientRequest {
  readonly type: 'client-request'
  readonly rpcId: string
  readonly method: string
  readonly payload: JsonRecord
}

export interface LegacyRpcError {
  readonly code: string
  readonly message: string
  readonly details?: unknown
}

export type LegacyRpcResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: LegacyRpcError }

export interface LegacyServerResponse {
  readonly type: 'server-response'
  readonly rpcId: string
  readonly result: LegacyRpcResult
}

type InvocationPlan =
  | {
    readonly kind: 'invoke'
    readonly namespace: string
    readonly method: string
    readonly args: JsonRecord
    readonly transform?: (value: unknown) => unknown
  }
  | { readonly kind: 'host-describe' }
  | { readonly kind: 'workspace-list' }
  | { readonly kind: 'session-models'; readonly request: JsonRecord }
  | { readonly kind: 'session-select-model'; readonly request: JsonRecord }
  | { readonly kind: 'session-history'; readonly request: JsonRecord }
  | { readonly kind: 'permission-command'; readonly sessionId: string; readonly line: string; readonly preset?: string; readonly nativeReceipt?: boolean }

const SINGLE_REQUEST_METHODS = new Set([
  'session.attachment',
  'session.cancel',
  'session.create',
  'session.fork',
  'session.openWorkspacePath',
  'session.rename',
  'session.search',
  'session.updateQueue',
  'workspace.archiveSession',
  'workspace.create',
  'workspace.delete',
  'workspace.insertBefore',
  'workspace.insertSessionBefore',
  'workspace.rename',
])

function recordOf(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : null
}

function present(value: JsonRecord, key: string): JsonRecord {
  return Object.hasOwn(value, key) ? { [key]: value[key] } : {}
}

function requestInvocation(method: string, payload: JsonRecord): InvocationPlan {
  const [namespace, remoteMethod] = method.split('.', 2)
  return {
    kind: 'invoke',
    namespace,
    method: remoteMethod,
    args: { request: payload },
  }
}

/**
 * Translate the stable mini-program RPC vocabulary into the post-0.1.2
 * Typert Remote vocabulary. This table deliberately lives on the Host: a
 * published mini program never needs a DSH-version switch or another review.
 */
export function planLegacyRpc(request: LegacyClientRequest): InvocationPlan {
  const { method, payload } = request
  if (method.includes('/')) {
    const split = method.indexOf('/')
    const namespace = method.slice(0, split)
    const remoteMethod = method.slice(split + 1)
    if (!namespace || !remoteMethod || remoteMethod.includes('/')) {
      throw new Error(`unsupported Remote endpoint: ${method}`)
    }
    let supplied = recordOf(payload.args)
    if (namespace === 'session' && remoteMethod === 'prompt' && supplied) {
      const { ownerInput: _credential, ...clean } = supplied
      const nested = recordOf(clean.request)
      if (nested) { const { ownerInput: _nestedCredential, ...nativeRequest } = nested; clean.request = nativeRequest }
      supplied = clean
    }
    if (namespace === 'commands' && remoteMethod === 'execute') {
      const args = supplied ?? {}
      const line = typeof args.line === 'string' ? args.line.trim() : ''
      if (/^\/permission(?:\s|$)/.test(line)) {
        const match = /^\/permission(?:[ \t]+([a-z][a-z0-9-]*))?[ \t]*$/.exec(line)
        if (!match || typeof args.agentId !== 'string' || !args.agentId.trim()
          || ['images', 'submittedAttachments'].some(key => args[key] !== undefined && (!Array.isArray(args[key]) || (args[key] as unknown[]).length))) {
          throw Object.assign(new Error('权限命令格式无效；未更改权限'), {code:'adapter/invalid-permission-command'})
        }
        return {kind:'permission-command',sessionId:args.agentId,line,nativeReceipt:true,...(match[1]?{preset:match[1]}:{})}
      }
      // Keep both representations in the plan only. The active Host descriptor
      // selects ONE field before invocation; strict gateways reject extras.
      const images = Array.isArray(args.images) ? args.images : []
      return {kind:'invoke',namespace,method:remoteMethod,args:{...args,images,
        submittedAttachments:args.submittedAttachments ?? images.map(image=>({...recordOf(image),type:'image'}))}}
    }
    return { kind: 'invoke', namespace, method: remoteMethod, args: supplied ?? {} }
  }
  if (method === 'host.describe') return { kind: 'host-describe' }
  if (method === 'workspace.list') return { kind: 'workspace-list' }
  if (method === 'session.history') {
    return { kind: 'session-history', request: payload }
  }
  if (method === 'session.list') {
    return {
      kind: 'invoke',
      namespace: 'session',
      method: 'list',
      args: { _request: payload },
    }
  }
  if (method === 'session.models') {
    return { kind: 'session-models', request: payload }
  }
  if (method === 'session.selectModel') return { kind: 'session-select-model', request: payload }
  if (method === 'session.prompt') {
    // Credentials belong exclusively to the authenticated compatibility bridge,
    // never the native prompt schema, durable user message or model context.
    const { ownerInput: _ownerInput, ...nativePayload } = payload
    // Released clients carry the permission picker through session.prompt.
    // DSH's native UI uses commands.execute: sending this to the model neither
    // changes permissions nor provides an authoritative success receipt.
    const parts = Array.isArray(payload.content) ? payload.content : []
    const first = recordOf(parts[0])
    const text = first?.type === 'text' && typeof first.text === 'string' ? first.text.trim() : ''
    if (/^\/permission(?:\s|$)/.test(text)) {
      const match = /^\/permission(?:[ \t]+([a-z][a-z0-9-]*))?[ \t]*$/.exec(text)
      if (!match || parts.length !== 1 || typeof payload.sessionId !== 'string' || !payload.sessionId.trim()) {
        throw Object.assign(new Error('权限命令格式无效；未发送聊天消息，也未更改权限'), { code: 'adapter/invalid-permission-command' })
      }
      return { kind: 'permission-command', sessionId: payload.sessionId, line: text,
        ...(match[1] ? { preset: match[1] } : {}) }
    }
    return requestInvocation(method, {
      ...nativePayload,
      requestId: typeof payload.requestId === 'string' && payload.requestId
        ? payload.requestId
        : request.rpcId,
    })
  }
  if (SINGLE_REQUEST_METHODS.has(method)) return requestInvocation(method, payload)
  if (method === 'host.openPath') {
    return {
      kind: 'invoke',
      namespace: 'session',
      method: 'openWorkspacePath',
      args: { request: payload },
    }
  }
  if (method === 'agentPreset.list') {
    return { kind: 'invoke', namespace: 'agentPresets', method: 'list', args: {} }
  }
  if (method === 'agentPreset.select') {
    return {
      kind: 'invoke',
      namespace: 'agentPresets',
      method: 'select',
      args: { agentId: payload.sessionId, agentPreset: payload.agentPreset },
      transform: value => ({ agentPreset: value }),
    }
  }
  if (method === 'settings.update') {
    return {
      kind: 'invoke',
      namespace: 'settings',
      method: 'update',
      args: {
        ns: payload.ns,
        patch: payload.patch,
        ...present(payload, 'expectedRevision'),
      },
    }
  }
  if (method === 'llm.providers') {
    return {
      kind: 'invoke',
      namespace: 'llm',
      method: 'listConfigurableProviders',
      args: {},
      transform: value => ({ providers: Array.isArray(value) ? value : [] }),
    }
  }
  if (method === 'llm.models') {
    return {
      kind: 'invoke',
      namespace: 'session',
      method: 'modelCatalog',
      args: {},
    }
  }
  if (method === 'subagent.list') {
    return {
      kind: 'invoke',
      namespace: 'subagents',
      method: 'list',
      args: { parentSessionId: payload.parentSessionId },
    }
  }
  if (method === 'subagent.interrupt') {
    return {
      kind: 'invoke',
      namespace: 'subagents',
      method: 'interruptByParent',
      args: {
        childSessionId: payload.childSessionId,
        parentSessionId: payload.parentSessionId,
        mode: payload.mode,
      },
    }
  }
  if (method.startsWith('goal.')) {
    const remoteMethod = method.slice('goal.'.length)
    const args: JsonRecord = { agentId: payload.sessionId }
    const mutation = {
      ...present(payload, 'objective'),
      ...present(payload, 'maxGoalRounds'),
    }
    if (remoteMethod === 'create') args.request = mutation
    else {
      args.ref = payload.ref
      if (remoteMethod === 'edit') args.request = mutation
    }
    return {
      kind: 'invoke', namespace: 'goals', method: remoteMethod, args,
      transform: value => {
        if (remoteMethod === 'create') return value
        if (remoteMethod === 'clear') return { cleared: true }
        const goal = recordOf(value)
        return { ref: { id: goal?.id, revision: goal?.revision } }
      },
    }
  }
  throw new Error(`unsupported legacy DSH RPC: ${method}`)
}

/** Feature detection keeps the same package loadable on pre-Gateway DSH. */
export function resolveTypertGateway(ctx: Context): TypertGatewayLike | null {
  const candidate = ctx.get('typertGateway') as Partial<TypertGatewayLike> | undefined
  if (!candidate || typeof candidate.invoke !== 'function' || typeof candidate.stream !== 'function') return null
  const query = ctx.get('sessionQuery') as { observeSession?: (...args: any[]) => Promise<any> } | undefined
  const agents = ctx.get('agents') as { get?: (id: string) => unknown } | undefined
  return {
    permissionCatalog: () => {
      // Read on demand so hot-loaded/withdrawn catalog contributions cannot
      // leave stale choices cached in the adapter. No selection is performed.
      try {
        const service = ctx.get('permissionPresets') as { catalog?: () => unknown } | undefined
        return typeof service?.catalog === 'function' ? service.catalog() : undefined
      }
      catch { return undefined } // Catalog failure must not make chat/history unreadable.
    },
    ...(typeof agents?.get === 'function' ? { canFollowSession: (id: string) => Boolean(agents.get!(id)) } : {}),
    ...(typeof query?.observeSession === 'function' ? { readSnapshot: async (address: Awaited<ReturnType<typeof resolveDshSessionAddress>>, maxMessages: number, signal: AbortSignal) => {
      const id = address.kind === 'session' ? address.sessionId : address.childSessionId
      const observation = await query.observeSession!(id, { signal, projectionMode: 'all' })
      try {
        signal.throwIfAborted()
        const cursor = observation.cursor
        if (!Number.isSafeInteger(cursor) || cursor < -1) throw new Error('DSH 只读会话快照无效')
        // page validates the durable address (including child ownership) and
        // performs native pagination. Retaining the observation is read-only.
        const page = recordOf(await invokeHostRemote(ctx, candidate, { namespace: 'session', method: 'page',
          args: { request: { address, throughSeq: cursor, maxMessages } }, signal }))
        return { type: 'snapshot', header: observation.header, cursor, records: page?.records,
          hasMore: page?.hasMore === true, projections: observation.projections ?? { asOfSeq: cursor, values: {} } }
      } finally { observation[Symbol.dispose]() }
    } } : {}),
    wireStream: candidate.wireStream ? { open: (endpoint, payload, signal) => openHostEvents(candidate, endpoint, payload, signal, ctx) } : undefined,
    invoke: async request => {
      // The generated commands/list Agent parameter can resume a cold Agent.
      // Reading composer suggestions is not consent to acquire a writer.
      if (request.namespace === 'commands' && request.method === 'list' && typeof agents?.get === 'function'
          && !agents.get(String(request.args.agentId))) {
        return Promise.reject(Object.assign(new Error('此会话尚未在当前节点激活，暂不加载命令建议；历史仍可查看'), { code: 'session/agent-unavailable' }))
      }
      if (request.namespace === 'session' && request.method === 'attachment') {
        const payload = await nativeAttachmentRequest(ctx, recordOf(request.args.request) ?? {}, request.signal)
        return invokeHostRemote(ctx, candidate, { ...request, args: { request: payload } })
      }
      return invokeHostRemote(ctx, candidate, request)
    },
    stream: request => withNativePeerStream(ctx, request.signal, lease => candidate.stream!(
      lease.peer ? { ...request, ...{ peer: lease.peer }, signal: lease.signal } : request)),
    commandAttachmentField: () => {
      const registry = ctx.get('typert') as { local?: { get(endpoint: string): {parameters?: readonly {wire?: string}[]} | undefined; hasSeen?(endpoint: string): boolean } } | undefined
      const descriptor = registry?.local?.get('commands/execute')
      if (descriptor) {
        const fields = descriptor.parameters?.map(parameter => parameter.wire) || []
        if (fields.includes('submittedAttachments') && !fields.includes('images')) return 'submittedAttachments'
        if (fields.includes('images') && !fields.includes('submittedAttachments')) return 'images'
        throw new Error('DSH 命令附件参数已变更；未执行命令')
      }
      if (registry?.local?.hasSeen?.('commands/execute')) throw new Error('DSH 命令接口正在更新，请稍后重试')
      // Development SRC mode predates/omits strict registration. The native
      // fileUploads service is present only with submitted-attachment commands.
      return ctx.get('fileUploads') ? 'submittedAttachments' : 'images'
    },
  }
}

export function commandArguments(gateway: Pick<TypertGatewayLike, 'commandAttachmentField'>, args: Readonly<JsonRecord>): JsonRecord {
  const field = gateway.commandAttachmentField?.() || 'images'
  const {images, submittedAttachments, ...rest} = args
  const value = field === 'submittedAttachments' ? submittedAttachments ?? (Array.isArray(images) ? images.map(image => ({...recordOf(image),type:'image'})) : []) : images ?? []
  if (field === 'images' && Array.isArray(submittedAttachments) && submittedAttachments.some(part => recordOf(part)?.type !== 'image')) throw new Error('此版本 DSH 命令不支持文件附件')
  return {...rest,[field]:value}
}

function errorResult(error: unknown): LegacyRpcResult {
  const value = recordOf(error)
  const code = typeof value?.code === 'string' && value.code
    ? value.code
    : 'adapter/internal'
  const message = error instanceof Error && error.message
    ? error.message
    : typeof value?.message === 'string' && value.message
      ? value.message
      : String(error)
  return {
    ok: false,
    error: {
      code,
      message,
      ...value && Object.hasOwn(value, 'details') ? { details: value.details } : {},
    },
  }
}

function historyEvents(records: unknown): { readonly event: unknown }[] {
  if (!Array.isArray(records)) return []
  return records.flatMap((record) => {
    const row = recordOf(record)
    const event = recordOf(row?.event)
    if (row?.type === 'event' && event) return [{ event }]
    if (row?.type !== 'chunks' || !event) return []
    return unpackChunkRow(event).map(item => ({ event: item }))
  })
}

/** Expand 0.1.2 packed history rows back into the stable event vocabulary. */
export function unpackChunkRow(event: JsonRecord): JsonRecord[] {
  const data = recordOf(event.data)
  if (!data || !Number.isSafeInteger(event.seq) || !Number.isSafeInteger(event.time)) return []
  const type = event.type
  const members = type === 'chunkrow/tool-call-chunks' ? data.args : data.texts
  if (!Array.isArray(members) || members.length === 0
      || members.some(item => typeof item !== 'string')) return []
  const gaps = Array.isArray(data.dt) ? data.dt : []
  if (gaps.length !== members.length - 1
      || gaps.some(gap => !Number.isSafeInteger(gap))) return []
  let time = Number(event.time)
  return members.map((member, index) => {
    if (index > 0) time += Number(gaps[index - 1])
    let chunk: JsonRecord
    if (type === 'chunkrow/text-chunks') {
      chunk = { type: 'text-delta', index: data.index, text: member }
    } else if (type === 'chunkrow/reasoning-chunks') {
      chunk = { type: 'reasoning-delta', index: data.index, text: member }
    } else if (type === 'chunkrow/tool-call-chunks') {
      chunk = {
        type: 'tool-call-delta',
        index: data.index,
        id: data.id,
        ...present(data, 'name'),
        argumentsDelta: member,
      }
    } else return {}
    return {
      type: 'assistant/chunk',
      seq: Number(event.seq) + index,
      time,
      data: { turn: data.turn, step: data.step, chunk },
    }
  }).filter(item => typeof item.type === 'string')
}

async function firstStreamFrame(
  gateway: TypertGatewayLike,
  namespace: string,
  method: string,
  args: JsonRecord,
  signal: AbortSignal,
): Promise<unknown> {
  const request = recordOf(args.request)
  if (namespace === 'session' && method === 'follow' && gateway.readSnapshot && request?.address) {
    return gateway.readSnapshot(request.address as Awaited<ReturnType<typeof resolveDshSessionAddress>>, Number(request.maxMessages) || 8, signal)
  }
  const opening = new AbortController()
  const iterable = await gateway.stream({ namespace, method, args, signal: AbortSignal.any([signal, opening.signal]) })
  const iterator = iterable[Symbol.asyncIterator]()
  try {
    const first = await iterator.next()
    if (first.done) throw new Error(`${namespace}/${method} ended before its baseline`)
    return first.value
  } finally {
    opening.abort()
    await iterator.return?.()
  }
}

async function historyValue(
  gateway: TypertGatewayLike,
  request: JsonRecord,
  signal: AbortSignal,
): Promise<unknown> {
  const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
  if (!sessionId) throw new Error('session.history requires sessionId')
  const maxMessages = Number.isSafeInteger(request.maxMessages)
    ? Math.max(1, Math.min(30, Number(request.maxMessages)))
    : 8
  return createHistoryPageReader(gateway, sessionId, signal)({
    maxMessages,
    ...(Number.isSafeInteger(request.beforeSeq) ? { beforeSeq: Number(request.beforeSeq) } : {}),
  })
}

/** One read transaction owns one native address. Latest reads pin a follow
 * snapshot; older-only reads already have an exclusive boundary and use page
 * directly. No cross-request cache or unrelated latest-tail download. */
export function createHistoryPageReader(
  gateway: TypertGatewayLike,
  sessionId: string,
  signal: AbortSignal,
): (request: { readonly maxMessages: number; readonly beforeSeq?: number }) => Promise<JsonRecord> {
  let address: ReturnType<typeof resolveDshSessionAddress> | undefined
  let opening: Promise<{ first: JsonRecord; maxMessages: number }> | undefined
  const readPage = async (request: { readonly maxMessages: number; readonly beforeSeq?: number }, throughSeq: number) => {
    const resolved = await (address ??= resolveDshSessionAddress(gateway, sessionId, signal))
    signal.throwIfAborted()
    const page = recordOf(await gateway.invoke({
      namespace: 'session', method: 'page',
      args: { request: { address: resolved, throughSeq, beforeSeq: request.beforeSeq, maxMessages: request.maxMessages } },
      signal,
    })) ?? {}
    signal.throwIfAborted()
    return { events: historyEvents(page.records), hasMore: page.hasMore === true }
  }
  return async request => {
    signal.throwIfAborted()
    if (!opening && request.beforeSeq !== undefined) {
      // Native page ends at min(throughSeq + 1, beforeSeq). The already
      // displayed first record proves this earlier cut; later live appends
      // cannot move it. Even beforeSeq=0 has a valid empty throughSeq=-1.
      return readPage(request, request.beforeSeq - 1)
    }
    if (!opening) {
      opening = (async () => {
        const resolved = await (address ??= resolveDshSessionAddress(gateway, sessionId, signal))
        signal.throwIfAborted()
        const maxMessages = request.maxMessages
        const first = recordOf(await firstStreamFrame(gateway, 'session', 'follow', {
          request: { address: resolved, maxMessages },
        }, signal))
        signal.throwIfAborted()
        if (first?.type !== 'snapshot' || !Number.isSafeInteger(first.cursor) || Number(first.cursor) < -1) {
          throw new Error('session/follow returned an invalid opening snapshot')
        }
        return { first, maxMessages }
      })()
    }
    const { first, maxMessages } = await opening
    signal.throwIfAborted()
    const latest = request.beforeSeq === undefined
    if (latest && request.maxMessages === maxMessages) {
      return {
        events: historyEvents(first.records),
        hasMore: first.hasMore === true,
        projections: withPresentationProjections(first.projections, gateway.permissionCatalog?.()),
        historyEndSeq: first.cursor,
      }
    }
    const page = await readPage(request, Number(first.cursor))
    return {
      ...page,
      ...(latest ? {
        projections: withPresentationProjections(first.projections, gateway.permissionCatalog?.()),
        historyEndSeq: first.cursor,
      } : {}),
    }
  }
}

async function workspaceValue(
  gateway: TypertGatewayLike,
  signal: AbortSignal,
): Promise<unknown> {
  const frame = recordOf(await firstStreamFrame(
    gateway,
    'workspace',
    'follow',
    {},
    signal,
  ))
  if (frame?.type !== 'baseline' || !recordOf(frame.value)) {
    throw new Error('workspace/follow returned an invalid baseline')
  }
  return frame.value
}

async function permissionCommandValue(
  gateway: Pick<TypertGatewayLike, 'invoke' | 'commandAttachmentField'>,
  plan: Extract<InvocationPlan, { kind: 'permission-command' }>,
  signal: AbortSignal,
  readHistory: (sessionId: string, signal: AbortSignal) => Promise<unknown>,
  flushPermission?: (sessionId: string) => Promise<void>,
): Promise<unknown> {
  signal.throwIfAborted()
  const command = recordOf(await gateway.invoke({
    namespace: 'commands', method: 'execute',
    args: commandArguments(gateway, { agentId: plan.sessionId, line: plan.line, images: [], submittedAttachments: [] }), signal,
  }))
  const result = recordOf(command?.result)
  if (result?.kind !== 'success') {
    throw Object.assign(new Error(typeof result?.text === 'string' && result.text
      ? result.text : 'DSH 未成功执行权限命令；请检查主机权限预设服务'), { code: 'adapter/command-failed' })
  }
  // Native commands append eagerly; a success receipt alone need not mean the
  // buffered log reached disk (notably when Windows closes the process).
  await flushPermission?.(plan.sessionId)
  signal.throwIfAborted()
  // Do not trust a command acknowledgement or optimistically echo the picker.
  // Read the same persisted projection used when reopening the conversation.
  const history = recordOf(await readHistory(plan.sessionId, signal))
  const permissions = recordOf(recordOf(recordOf(history?.projections)?.values)?.permissions)
  const current = permissions?.currentValue
  if (typeof current !== 'string' || (plan.preset && current !== plan.preset)) {
    throw Object.assign(new Error('权限命令已执行，但未确认目标权限；请刷新会话核对当前权限'), {
      code: 'adapter/permission-not-applied',
    })
  }
  return plan.nativeReceipt ? command : { accepted: true, command: true, permission: current, commandId: command?.commandId }
}

/** The 0.1.1 Gateway has invoke but no stream; retain its native history API. */
export async function invokeLegacyPermissionRpc(
  gateway: Pick<TypertGatewayLike, 'invoke'>,
  request: LegacyClientRequest,
  signal: AbortSignal,
  readHistory: (sessionId: string, signal: AbortSignal) => Promise<unknown>,
  flushPermission?: (sessionId: string) => Promise<void>,
): Promise<LegacyServerResponse | null> {
  let result: LegacyRpcResult
  try {
    const plan = planLegacyRpc(request)
    if (plan.kind !== 'permission-command') return null
    result = { ok: true, value: await permissionCommandValue(gateway, plan, signal, readHistory, flushPermission) }
  } catch (error) { result = errorResult(error) }
  return { type: 'server-response', rpcId: request.rpcId, result }
}

async function sessionModelsValue(
  gateway: TypertGatewayLike,
  request: JsonRecord,
  signal: AbortSignal,
): Promise<unknown> {
  const format = modelIdentityFormat(request)
  const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
  if (!sessionId) throw new Error('session.models requires sessionId')
  const address = await resolveDshSessionAddress(gateway, sessionId, signal)
  const [rawCatalog, rawSnapshot] = await Promise.all([
    gateway.invoke({ namespace: 'session', method: 'modelCatalog', args: {}, signal }),
    firstStreamFrame(gateway, 'session', 'follow', {
      request: { address, maxMessages: 1 },
    }, signal),
  ])
  const catalog = recordOf(rawCatalog)
  const snapshot = recordOf(rawSnapshot)
  const projections = recordOf(snapshot?.projections)
  const selection = recordOf(recordOf(projections?.values)?.modelSelection)
  if (!catalog || snapshot?.type !== 'snapshot' || !projections) {
    throw new Error('DSH returned an invalid model catalog or Session snapshot')
  }
  // modelCatalog is deployment-wide. Session-local pending intent wins over
  // the last consumed selection; only a never-configured Session uses default.
  const current = selection?.next ?? selection?.lastUsed ?? catalog.default
  if (!recordOf(current)) throw new Error('DSH returned no usable model selection')
  return presentModelCatalog(catalog, current, format)
}

async function selectModelValue(gateway: TypertGatewayLike, request: JsonRecord, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted()
  modelIdentityFormat(request)
  const { modelIdentity: _format, childSession, ...native } = request
  let aliased = false
  if (needsModelAliasResolution(request)) {
    const catalog = await gateway.invoke({ namespace: 'session', method: 'modelCatalog', args: {}, signal })
    const resolved = resolveModelAlias(catalog, request)
    native.model = resolved.model
    aliased = resolved.aliased
  }
  signal.throwIfAborted()
  // Exactly one native mutation. DSH still validates provider, reasoning effort,
  // session ownership and permissions. A receipt is not permission to replay.
  const {sessionId, ...selection} = native
  const result = childSession === true
    ? await gateway.invoke({namespace:'subagents', method:'selectModelByUser', args:{request:{childSessionId:sessionId, ...selection}}, signal})
    : await gateway.invoke({ namespace: 'session', method: 'selectModel', args: { request: native }, signal })
  const receipt = recordOf(result)
  return aliased && receipt && recordOf(receipt.selected)
    ? { ...receipt, selected: legacyModelSelection(receipt.selected) } : result
}

/** Execute one stable request and restore the pre-0.1.2 HTTP envelope. */
export async function invokeLegacyRpc(
  gateway: TypertGatewayLike,
  request: LegacyClientRequest,
  options: {
    readonly signal: AbortSignal
    readonly describeHost: () => unknown
    readonly flushPermission?: (sessionId: string) => Promise<void>
  },
): Promise<LegacyServerResponse> {
  let result: LegacyRpcResult
  try {
    const plan = planLegacyRpc(request)
    let value: unknown
    if (plan.kind === 'host-describe') value = options.describeHost()
    else if (plan.kind === 'workspace-list') value = await workspaceValue(gateway, options.signal)
    else if (plan.kind === 'session-history') value = await historyValue(gateway, plan.request, options.signal)
    else if (plan.kind === 'session-models') value = await sessionModelsValue(gateway, plan.request, options.signal)
    else if (plan.kind === 'session-select-model') value = await selectModelValue(gateway, plan.request, options.signal)
    else if (plan.kind === 'permission-command') value = await permissionCommandValue(gateway, plan, options.signal,
      (sessionId, signal) => historyValue(gateway, { sessionId, maxMessages: 1 }, signal), options.flushPermission)
    else {
      for (let attempt = 0; ; attempt++) {
        try {
          options.signal.throwIfAborted()
          value = await gateway.invoke({
            namespace: plan.namespace,
            method: plan.method,
            args: plan.namespace === 'commands' && plan.method === 'execute' ? commandArguments(gateway, plan.args) : plan.args,
            signal: options.signal,
          })
          break
        } catch (error) {
          // 0.1.2's Windows atomic mkdir can vanish between the two persistence
          // directory reads. Retry only this recognizable read-only listing
          // race, never a mutation or a general persistence failure.
          const failure = recordOf(error)
          if (request.method !== 'session.list' || attempt >= 2
              || failure?.code !== 'SESSION_QUERY_PERSISTENCE_FAILED'
              || typeof failure.message !== 'string'
              || !/ENOENT.*scandir.*[\\/]\.dsh-mkdir-[^\\/]+$/.test(failure.message)) throw error
          await delay(25 * (attempt + 1), undefined, { signal: options.signal })
        }
      }
      if (plan.transform) value = plan.transform(value)
    }
    result = { ok: true, value }
  } catch (error: unknown) {
    result = errorResult(error)
  }
  return { type: 'server-response', rpcId: request.rpcId, result }
}

/** Reject carrier smuggling and malformed JSON before a Host call executes. */
export function parseLegacyClientRequest(
  pathMethod: string,
  value: unknown,
): LegacyClientRequest {
  const body = recordOf(value)
  if (body?.type !== 'client-request'
      || typeof body.rpcId !== 'string' || body.rpcId.length === 0 || body.rpcId.length > 256
      || typeof body.method !== 'string' || body.method !== pathMethod
      || body.method.length > 160
      || !recordOf(body.payload)) {
    throw new Error('invalid DSH client-request envelope')
  }
  return body as unknown as LegacyClientRequest
}
