import { workspaceDirectory } from '../dsh-workspace-directory.js'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { ScopedCapabilities } from './scoped-capabilities.js'
import { hostFeatureAccess } from '../feature-access.js'
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import { defaultGateStatePath } from '../agent-metadata.js'
import { HumanToolsCore, type HumanStore } from './core.js'
import { HumanFileStore } from './store.js'
import { actionReceiptRecovery } from './receipt-recovery.js'
import { registerHumanContext, dshHumanToolsAvailable, humanShareTool, humanMembersTool, humanRemindTool } from './dsh.js'
import { object, humanTaskRef, type HumanTaskRef, type HumanAckWireRequest, type HumanActionRequest, type HumanSurface } from './protocol.js'
import { createCapabilityManifest } from '../human-workflow/capabilities.js'
import { WorkflowFileStore } from '../human-workflow/persistence.js'
import { nativeSessionReadSupported, readNativeSession } from '../human-workflow/session-read-native.js'
import { WorkflowArchiveStore, WORKFLOW_LONG_TERM_BYTES } from '../human-workflow/archive-store.js'
import { ModeRegistry } from '../human-workflow/mode-package.js'
import { WorkflowRecords } from '../human-workflow/workflow-records.js'
import { humanWorkflowTools, registerHumanWorkflowContext } from '../human-workflow/dsh-tools.js'
import { WorkflowReplica, REPLICA_MAX_BYTES, WORKFLOW_DRAFT_TTL_MS, WORKFLOW_SOURCE_GRANT_TTL_MS } from '../human-workflow/replica.js'
import { workflowQueryTools } from '../human-workflow/query-tools.js'
import { exact, fail, row, type WorkflowDataStore, type WorkflowScope } from '../human-workflow/data.js'
import type { WorkflowTransport } from '../human-workflow/transport.js'
import { registerHumanWorkflowSkill } from '../human-workflow/dsh-skill.js'
import { AssistantRegistry } from '../assistant-presets/registry.js'
import { createNativeAssistantAdapter } from '../assistant-presets/native-installation.js'
import type { NativeAssistantAdapter } from '../assistant-presets/types.js'
import { AssistantSessionIntents } from '../assistant-presets/session-intents.js'
import { AssistantBusinessRecords } from '../assistant-presets/business.js'
import { assistantTools, registerAssistantContext, nativeComposedPreset } from '../assistant-presets/tools.js'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { ReceiverKeyring, ReceiverKeyFileStore } from '../human-workflow/receiver-keyring.js'
import { SubmissionReceiver } from '../human-workflow/receiver.js'
import { downloadSubmission } from '../human-workflow/receiver-download.js'
import { WorkflowLifecycle } from '../human-workflow/lifecycle.js'
import { lifecycleTools } from '../human-workflow/lifecycle-tools.js'
import { submissionFileTool } from '../human-workflow/submission-file-tools.js'
import { WorkflowAutomation, automationPolicyView, automationPreviewView } from '../human-workflow/automation-engine.js'
import { createNativeAutomationAdapter, installNativeAutomationGate } from '../human-workflow/automation-native.js'
import { automationTools } from '../human-workflow/automation-tools.js'
import { automationProposalTools } from '../human-workflow/automation-proposal-tools.js'
import type { AutomationConfig, NativeAutomationAdapter } from '../human-workflow/automation-types.js'
import { CardCoverAssets, CARD_COVER_LEDGER_MAX_BYTES } from './card-cover-assets.js'
import { humanCardAsset, type HumanCardAsset } from './card-cover.js'
import { cardCoverTool } from './card-cover-tools.js'
import { uploadCardCover } from './card-cover-upload.js'
import { normalizeCardCoverImage } from './card-cover-renderer.js'
import type { AgentResourcesService } from '../agent-resources.js'
import type { WechatAttachmentService } from '../attachment-service.js'
import { WorkspaceDirectory } from '../human-workflow/workspace-directory.js'
import { workspaceTools } from '../human-workflow/workspace-tools.js'
import type { PrivateInputNative } from '../human-workflow/private-input-native.js'

export interface HumanToolsConfig { readonly enabled?: boolean; readonly store?: HumanStore
  readonly privateInput?: PrivateInputNative
  readonly assistants?: false | { native?: NativeAssistantAdapter; registryStore?: WorkflowDataStore; businessStore?: WorkflowDataStore; sessionIntentStore?: WorkflowDataStore }
  readonly workflow?: { transport: WorkflowTransport; modeStore?: WorkflowDataStore; recordStore?: WorkflowDataStore; replicaStore?: WorkflowDataStore
    lifecycleStore?: WorkflowDataStore; receiverKeyStore?: WorkflowDataStore; receiverRoot?: string
    automationStore?: WorkflowDataStore; automationNative?: NativeAutomationAdapter; coverStore?: WorkflowDataStore; workspaceStore?: WorkflowDataStore } }
export interface CoverPreviewRequest { scope: string; surfaceId: string; revision: 1; requestId: string }
export interface AutomationTaskRequest { scope: string; taskRef: HumanTaskRef }
export interface AutomationPreviewRequest extends AutomationTaskRequest { config: AutomationConfig; expectedRevision: number }
export interface AutomationApproveRequest extends AutomationTaskRequest { previewId: string; digest: string; expectedRevision: number }
export interface AutomationPauseRequest extends AutomationTaskRequest { expectedRevision: number }
export interface AutomationStatusRequest extends AutomationTaskRequest { cursor?: string }
export interface ModeVersionRequest { scope: string; id: string; version: number }
export interface ModeApprovalRequest extends ModeVersionRequest { digest: string; previewId: string; expectedActivationVersion: number }
export interface AssistantVersionRequest { id: string; version: number }
export interface AssistantInstallRequest extends AssistantVersionRequest { digest: string; previewId: string }
export interface AssistantDraftRequest { templateId?: string; definitionJson?: string; id?: string; expectedVersion?: number; sourceId?: string; sourceVersion?: number }
export interface HumanResult { readonly ok: boolean; readonly valueJson?: string; readonly error?: { readonly code: string; readonly message: string } }
/** Private owner RPC only. Never mount this namespace on a published/guest route. */
export class HumanToolsService extends TypertRemoteService {
  static inject = ['tools', 'agents', 'sessions', 'systemPrompt']
  private core?: HumanToolsCore
  private ready?: Promise<void>
  private readonly lifetime = new AbortController()
  private readonly modelCapabilities = new ScopedCapabilities(this.lifetime.signal, async (tool, signal) => {
    if (!SAFE_GROUP_READ_TOOLS.has(tool)) await hostFeatureAccess(this.host).assert('group_assistant')
    signal.throwIfAborted()
  })
  private unregister?: () => void
  private workflow?: { transport: WorkflowTransport; modes: ModeRegistry; records: WorkflowRecords; replica: WorkflowReplica }
  private assistants?: { registry: AssistantRegistry; business: AssistantBusinessRecords; native: NativeAssistantAdapter; sessionIntents?: AssistantSessionIntents }
  private lifecycle?: { runtime: WorkflowLifecycle; keys: ReceiverKeyring; receiver?: SubmissionReceiver; unsubscribe(): void }
  private automation?: WorkflowAutomation
  private covers?: CardCoverAssets
  private directory?: WorkspaceDirectory
  private automationReason = '宿主尚不支持受控原生自动处理；手动群任务仍可使用'
  constructor(private readonly host: Context, config: HumanToolsConfig = {}) {
    super(host, 'humanTools')
    // Installed before optional/async initialization and retained when disabled:
    // persisted plugin inbox input is never ambient permission to run again.
    const removeAutomationGate = installNativeAutomationGate(host)
    host.effect(() => async () => {
      this.lifetime.abort(disabled())
      const drained = this.core?.close()
      try {
        try { this.modelCapabilities.close() } finally { this.unregister?.() }
      } finally {
        try {
          // Once lifecycle mounted, an automation store may still be opening.
          // Drain its aborted initializer before a replacement fiber can load.
          // A pending initial action read has no mounted writer and retains
          // the existing non-blocking disabled/late-disposed host behavior.
          if (this.lifecycle) await this.ready?.catch(() => {})
          await Promise.all([drained, this.workflow?.modes.close(), this.workflow?.records.close(), this.workflow?.replica.close(), this.closeAssistants(), this.closeLifecycle(), this.covers?.close(), this.directory?.close()])
        }
        finally { removeAutomationGate() }
      }
    })
    if (!config.enabled) return
    this.ready = this.initialize(config)
    // Failure disables this optional experiment, never the mature gate/host.
    void this.ready.catch(cause => console.warn('[human-tools] unavailable:', cause instanceof Error ? cause.message : String(cause)))
  }
  /** Internal native composition API, deliberately not a Remote method.
   * Await backend readiness without creating a session or changing a preset. */
  async mountCapabilities(ctx: Context): Promise<() => void> {
    await hostFeatureAccess(this.host).assert('group_assistant')
    if (!this.ready) throw disabled()
    await this.ready
    this.lifetime.signal.throwIfAborted()
    hostFeatureAccess(this.host).assertCurrent('group_assistant')
    if (!this.core) throw disabled()
    return this.modelCapabilities.mount(ctx)
  }
  hasMountedTools(scope: object, names: readonly string[]): boolean {
    return this.modelCapabilities.hasMountedTools(scope, names)
  }
  private async initialize(config: HumanToolsConfig): Promise<void> {
    if (!dshHumanToolsAvailable(this.host)) throw new Error('此DSH不支持原生工具/会话上下文')
    // Resolve the actual host profile, including linked/native installations.
    // Web and Desktop must never share one action ledger on the same computer.
    const store = config.store || new HumanFileStore(path.join(path.dirname(defaultGateStatePath(this.host)), 'human-tools-v1.json'))
    const readRecovery = config.workflow && actionReceiptRecovery(config.workflow.transport, async (scope, generation, signal) => {
      const active = AbortSignal.any([signal, this.lifetime.signal])
      if (await this.claimGeneration(scope, active) !== generation) throw originUnavailable()
      active.throwIfAborted()
    })
    const core = await HumanToolsCore.open(store, () => randomBytes(16).toString('hex'), Date.now, (origin, asset) => {
      if (!this.covers || !this.workflow) throw fail('cover-unavailable', '此节点尚不能准备封面图片')
      this.covers.assertAsset({ nodeId: this.workflow.transport.nodeId, sessionId: origin.scope, sessionGeneration: origin.generation }, asset)
    }, readRecovery && ((source, signal) => readRecovery(source, AbortSignal.any([signal, this.lifetime.signal]))))
    if (this.lifetime.signal.aborted) { core.close(); return }
    this.core = core
    const unregisterTools: (() => void)[] = []
    try {
      if (config.workflow) {
        const { transport } = config.workflow
        transport.assertIdentity()
        if (!/^[A-Za-z0-9_-]{16,128}$/.test(transport.nodeId)) throw fail('workflow-node-invalid', '节点身份无效')
        const file = (kind: string) => new WorkflowFileStore(path.join(path.dirname(defaultGateStatePath(this.host)), `human-workflow-${transport.nodeId}-${kind}.json`),
          kind === 'facts' ? REPLICA_MAX_BYTES : ['automation', 'lifecycle'].includes(kind) ? WORKFLOW_LONG_TERM_BYTES : undefined)
        const archival = (kind: 'automation' | 'lifecycle') => WorkflowArchiveStore.open({ index: file(kind),
          root: path.join(path.dirname(defaultGateStatePath(this.host)), `human-workflow-${transport.nodeId}-${kind}-archive`),
          nodeId: transport.nodeId, kind: kind === 'automation' ? 'runs' : 'analyses' })
        const replica = await WorkflowReplica.open(config.workflow.replicaStore || file('facts'), transport)
        let modes: ModeRegistry | undefined, records: WorkflowRecords | undefined
        try {
          const capabilities = () => { transport.assertIdentity(); const automation = this.automation?.capability(); return createCapabilityManifest(transport.nodeId, { 'task.query': { status: 'available' },
            'task.private-publish': this.lifecycle && config.privateInput?.supported() ? { status: 'available' } : { status: 'blocked', reason: '当前宿主尚不能核对真实用户输入；可继续准备内容并使用确认按钮。' },
            'assistant.design': this.assistants && !this.lifetime.signal.aborted
              && ['human_assistant_catalog', 'human_assistant_draft', 'human_assistant_get'].every(name => this.modelCapabilities.has(name))
              ? { status: 'available' } : { status: 'blocked', reason: '助手设计服务未启用或所需工具尚未注册；原生安装支持须另行核对。' },
            'workspace.directory': this.directory && typeof (this.host.get('workspaceRegistry') as any)?.list === 'function'
              && Array.isArray((this.host.get('workspaceRegistry') as any)?.archivedSessionIds)
              ? { status: 'available' } : { status: 'blocked', reason: '需要宿主可核对的真实工作区及会话状态；不能用Agent提供的路径或普通记忆代替。' },
            'task.reshare': this.lifecycle ? { status: 'available' } : { status: 'blocked', reason: '原任务在线核验及补发工具尚未就绪。' },
            'surface.cover-image': this.covers ? { status: 'available' } : { status: 'blocked', reason: '封面资产服务未就绪；旧无封面群卡仍可使用。' },
            'automation.run': automation?.supported ? { status: 'available' } : { status: 'blocked', reason: automation?.reason || this.automationReason },
            ...(this.lifecycle ? { 'surface.form-collection': { status: 'available' as const }, 'task.audience-select': { status: 'available' as const }, 'task.audience-known': { status: 'available' as const }, 'task.lifecycle': { status: 'available' as const },
              'recipient.query': { status: 'available' as const }, 'result.private': { status: 'available' as const },
              ...(this.lifecycle.receiver ? { 'submission.receive': { status: 'available' as const }, 'submission.file-receive': { status: 'available' as const } } : {}) } : {}) }) }
          modes = await ModeRegistry.open(config.workflow.modeStore || file('modes'),
            { nodeId: transport.nodeId, capabilities, randomId: () => randomBytes(16).toString('hex') })
          records = await WorkflowRecords.open(config.workflow.recordStore || file('records'),
            { nodeId: transport.nodeId, modes, randomId: () => randomBytes(16).toString('hex'), validateReferences: (scope, refs) => replica.validateReferences(scope, refs) })
          this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
          this.workflow = { transport, modes, records, replica }
          try {
            this.covers = await CardCoverAssets.open({ transport,
              store: config.workflow.coverStore || new WorkflowFileStore(path.join(path.dirname(defaultGateStatePath(this.host)), `human-workflow-${transport.nodeId}-covers.json`), CARD_COVER_LEDGER_MAX_BYTES),
              upload: uploadCardCover,
              read: async (scope, source, signal) => {
                let data: Uint8Array, mediaType: string
                if (source.kind === 'attachment') {
                  const reader = this.host.get('wechatAttachment') as WechatAttachmentService | undefined
                  if (!reader?.readSessionImage) throw fail('cover-source-unavailable', '此宿主暂不能核对会话图片')
                  const value = await reader.readSessionImage(scope.sessionId, source.attachmentId, signal); data = value.data; mediaType = value.mediaType
                } else {
                  const reader = this.host.get('agentResources' as never) as AgentResourcesService | undefined
                  if (!reader?.readWorkspaceFile) throw fail('cover-source-unavailable', '此宿主暂不能核对工作区文件')
                  const value = await reader.readWorkspaceFile(scope.sessionId, source.reference, signal); data = value.data
                  // Detect encoded raster header; never trust the filename.
                  mediaType = data[0] === 137 && data[1] === 80 && data[2] === 78 && data[3] === 71 ? 'image/png'
                    : data[0] === 255 && data[1] === 216 ? 'image/jpeg' : ''
                }
                if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') throw fail('cover-source-invalid', '封面仅接受真实PNG或JPEG图片')
                return normalizeCardCoverImage(data, mediaType, signal)
              } })
            this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
            unregisterTools.push(this.modelCapabilities.add(cardCoverTool(transport.nodeId, this.covers, exec => {
              this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
              if (!exec.agent || (this.host.get('agents') as any)?.get(String(exec.agent.id)) !== exec.agent) throw fail('cover-scope-invalid', '不是当前原生Agent')
            })))
          } catch { await this.covers?.close(); this.covers = undefined; this.lifetime.signal.throwIfAborted(); transport.assertIdentity() }
          const keyFile = path.join(path.dirname(defaultGateStatePath(this.host)), `human-workflow-${transport.nodeId}-receiver-keys.json`)
          const keys = await ReceiverKeyring.open(config.workflow.receiverKeyStore || new ReceiverKeyFileStore(keyFile), transport.nodeId)
          let receiver: SubmissionReceiver | undefined, runtime: WorkflowLifecycle | undefined
          try {
            const attachments = this.host.get('attachments') as AttachmentStore | undefined
            this.directory = await WorkspaceDirectory.open(config.workflow.workspaceStore || new WorkflowFileStore(path.join(path.dirname(defaultGateStatePath(this.host)), `human-workflow-${transport.nodeId}-workspace-directory.json`), 16 * 1024 * 1024), {
              transport, published: (scope, id, signal) => core.publishedEvidence(scope, id, signal), host: {
                header: (id, signal) => this.workspaceHeader(id, signal),
                workspaces: () => {
                  const registry = this.host.get('workspaceRegistry') as any
                  if (typeof registry?.list !== 'function') throw fail('workspace-unavailable', '宿主暂不能可靠核对原生工作区，请更新宿主后使用共享目录')
                  return registry.list().map((w: any) => ({ id: w.id, path: workspaceDirectory(registry, w), sessionIds: w.sessionIds }))
                }, archived: () => {
                  const registry = this.host.get('workspaceRegistry') as any
                  if (!Array.isArray(registry?.archivedSessionIds)) throw fail('workspace-unavailable', '宿主暂不能核对会话归档状态')
                  return registry.archivedSessionIds
                },
              },
            })
            if (typeof attachments?.validateImage === 'function' && typeof attachments?.saveImage === 'function') {
              receiver = await SubmissionReceiver.open({ root: config.workflow.receiverRoot || path.join(path.dirname(keyFile), `human-workflow-${transport.nodeId}-received`),
                nodeId: transport.nodeId, keys, assertIdentity: () => transport.assertIdentity(), download: downloadSubmission,
                validateImage: (image, mediaType) => attachments.validateImage({ data: image, mediaType }),
                ack: (origin, taskRef, delivery, signal) => transport.request('objects/ack', { scope: origin.sessionId, sessionGeneration: origin.sessionGeneration,
                  taskRef, submissionId: delivery.submissionId, claimId: delivery.claimId, version: delivery.version,
                  manifestDigest: delivery.envelope.manifestDigest, cipherDigest: delivery.envelope.cipherDigest }, signal) })
            }
            runtime = await WorkflowLifecycle.open({ transport, keys, receiver, store: config.workflow.lifecycleStore || await archival('lifecycle'),
              workspaceAccess: (scope, task, signal) => this.directory!.access(scope, task, signal),
              coverAuthority: (scope, asset) => { if (!this.covers) throw fail('cover-unavailable', '封面资产不可用'); this.covers.assertAsset(scope, asset) } })
            this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
            const current = runtime
            this.lifecycle = { runtime, keys, receiver, unsubscribe: replica.onSynchronized((binding, tasks) => {
              void current.synced(binding, tasks, this.lifetime.signal).then(() => this.automation?.drive(this.lifetime.signal)).catch(() => {})
            }) }
            const nativeAutomation = config.workflow.automationNative || createNativeAutomationAdapter(this.host, {
              authorize: () => hostFeatureAccess(this.host).assert('group_assistant'),
              current: () => hostFeatureAccess(this.host).assertCurrent('group_assistant'),
            })
            let automation: WorkflowAutomation | undefined
            const unregisterAutomation: (() => void)[] = []
            try {
              // Keep the ledger/adapter alive even if optional native services
              // are still starting (or an old host never supplies them).
              // capability/preview/dispatch recheck the actual APIs; opening
              // this ledger does not approve, resume, or run an Agent.
              automation = await WorkflowAutomation.open({ nodeId: transport.nodeId, store: config.workflow.automationStore || await archival('automation'), native: nativeAutomation,
                authority: { assertIdentity: () => transport.assertIdentity(), inspect: (scope, task, signal, extra) => current.inspectAutomation(scope, task, signal, extra),
                  ready: (scope, task, submission, signal) => current.readyAutomation(scope, task, submission, signal) },
                tools: (run, policy, authorize, saved) => automationTools({ lifecycle: current, core, run, policy, authorize, saved,
                  ...(receiver && attachments ? { saveImage: (data, mediaType) => attachments.saveImage({ data, mediaType }) } : {}) }) })
              this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
              for (const tool of automationProposalTools({ nodeId: transport.nodeId, runtime: automation, assertAgent: exec => {
                this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
                if (!exec.agent || (this.host.get('agents') as any)?.get(String(exec.agent.id)) !== exec.agent) throw fail('workflow-scope-invalid', '不是当前原生 Agent')
              } })) unregisterAutomation.push(this.modelCapabilities.add(tool))
              this.automation = automation; unregisterTools.push(...unregisterAutomation)
            } catch {
              unregisterAutomation.reverse().forEach(remove => remove())
              this.automationReason = '自动处理账本或原生适配不可用；已停止自动运行，手动群任务仍可使用'
              if (automation) await automation.close(); else await nativeAutomation.close()
              this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
            }
            if (receiver) unregisterTools.push(this.modelCapabilities.add(submissionFileTool({ nodeId: transport.nodeId, lifecycle: runtime,
              assertAgent: exec => {
                this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
                const agents = this.host.get('agents') as { get(id: string): unknown } | undefined
                if (!exec.agent || agents?.get(String(exec.agent.id)) !== exec.agent) throw fail('workflow-scope-invalid', '调用者不是当前真实Agent')
              } })))
            const assertAgent = (exec: import('@deepseek-ai/dsh-tools').ToolRunContext) => {
              this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
              if (!exec.agent || (this.host.get('agents') as any)?.get(String(exec.agent.id)) !== exec.agent) throw fail('workflow-scope-invalid', '调用者不是当前真实Agent')
            }
            for (const tool of workspaceTools({ nodeId: transport.nodeId, directory: this.directory, lifecycle: runtime, core, assertAgent }))
              unregisterTools.push(this.modelCapabilities.add(tool))
            for (const tool of lifecycleTools({ nodeId: transport.nodeId, lifecycle: runtime, core, directory: this.directory,
              ...(config.privateInput ? { ownerInput: (exec, taskRef, draftRef) => config.privateInput!.ownerInput(exec, taskRef, draftRef),
                ownerInputStatus: (exec: import('@deepseek-ai/dsh-tools').ToolRunContext) => config.privateInput!.ownerInputStatus(exec) } : {}),
              assertAgent: exec => {
                this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
                const agents = this.host.get('agents') as { get(id: string): unknown } | undefined
                if (!exec.agent || agents?.get(String(exec.agent.id)) !== exec.agent) throw fail('workflow-scope-invalid', '调用者不是当前真实Agent')
              }, ...(receiver && attachments ? { saveImage: (data: Uint8Array, mediaType: 'image/png' | 'image/jpeg') => attachments.saveImage({ data, mediaType }) } : {}) }))
              unregisterTools.push(this.modelCapabilities.add(tool))
          } catch (cause) { await Promise.all([runtime?.close(), receiver?.close()]); await keys.close(); throw cause }
          const options = { nodeId: transport.nodeId, modes, records, capabilities,
            prepareCard: (input: { scope: WorkflowScope; callId: string; rootCallId: string; title: string; body: string; sourceSurfaceId?: string }, signal: AbortSignal) => {
              transport.assertIdentity()
              return core.create({ scope: input.scope.sessionId, generation: input.scope.sessionGeneration, callId: input.callId,
                rootCallId: input.rootCallId }, input.title, input.body, signal, input.sourceSurfaceId)
            } }
          for (const tool of [...humanWorkflowTools(options), ...workflowQueryTools(transport.nodeId, replica)]) {
            const execute = tool.execute
            unregisterTools.push(this.modelCapabilities.add({ ...tool, async execute(args, exec) {
              transport.assertIdentity(); const result = await execute(args, exec); transport.assertIdentity(); return result
            } }))
          }
          unregisterTools.push(this.modelCapabilities.contribute(ctx => registerHumanWorkflowContext(ctx, options)))
          unregisterTools.push(this.modelCapabilities.contribute(ctx => {
            const remove = registerHumanWorkflowSkill(ctx)
            if (!remove) throw new Error('当前 DSH 尚不能装载协作技能，未启用该能力组件')
            return remove
          }))
          if (config.assistants !== false) {
            const assistantConfig = config.assistants || {}, native = assistantConfig.native || createNativeAssistantAdapter(this.host, {
              access: { authorize: () => hostFeatureAccess(this.host).assert('group_assistant'), current: () => hostFeatureAccess(this.host).assertCurrent('group_assistant') },
            })
            let registry: AssistantRegistry | undefined, business: AssistantBusinessRecords | undefined
            try {
              registry = await AssistantRegistry.open(assistantConfig.registryStore || file('assistants'), {
                nodeId: transport.nodeId, native, assertIdentity: () => transport.assertIdentity(),
              })
              business = await AssistantBusinessRecords.open(assistantConfig.businessStore || file('assistant-work'), {
                nodeId: transport.nodeId, registry, assertIdentity: () => transport.assertIdentity(),
              })
              this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
              this.assistants = { registry, business, native }
              // Isolate optional launch-journal failure from existing assistant
              // tools. The special launch entry then fails closed, not native UI.
              try {
                const get = (name: string): any => this.host.get(name as never)
                this.assistants.sessionIntents = await AssistantSessionIntents.open({ nodeId: transport.nodeId,
                  store: assistantConfig.sessionIntentStore || file('assistant-session-intents'), assertIdentity: () => transport.assertIdentity(),
                  installed: async (presetId, signal) => {
                    const verified = await registry!.verifyPreset(presetId, signal)
                    if (verified !== undefined) return verified
                    const presets = get('agentPresets')
                    if (presets?.defaultId !== presetId || typeof presets?.resolve !== 'function') return false
                    const resolved = await presets.resolve(presetId)
                    return row(resolved) && resolved.id === presetId && resolved.broken === undefined && presets.defaultId === presetId
                  },
                  supported: () => nativeSessionReadSupported(this.host) && typeof get('sessionController')?.create === 'function'
                    && typeof get('agentPresets')?.readDocument === 'function',
                  inspect: (id, signal) => readNativeSession(this.host, id, signal), workspace: id => {
                    const registry = get('workspaceRegistry'), w = registry?.get(id)
                    const path = w && workspaceDirectory(registry, w)
                    return path ? { path, sessionIds: w.sessionIds } : undefined
                  } })
              } catch { /* Never fall back to unjournaled automatic creation. */ }
              this.lifetime.signal.throwIfAborted(); transport.assertIdentity()
              const assistantOptions = { nodeId: transport.nodeId, registry, business, assertIdentity: () => transport.assertIdentity(),
                composedPreset: (agent: Parameters<typeof nativeComposedPreset>[1]) => nativeComposedPreset(this.host, agent) }
              for (const tool of assistantTools(assistantOptions)) unregisterTools.push(this.modelCapabilities.add(tool))
              unregisterTools.push(this.modelCapabilities.contribute(ctx => registerAssistantContext(ctx, assistantOptions)))
            } catch (cause) {
              await native.close(); await Promise.all([registry?.close(), business?.close()]); throw cause
            }
          }
          replica.start()
        } catch (cause) { await Promise.all([replica.close(), modes?.close(), records?.close()]); this.workflow = undefined; throw cause }
      }
      for (const tool of [humanShareTool(core), humanMembersTool(core), humanRemindTool(core)]) {
        const execute = tool.execute
        unregisterTools.push(this.modelCapabilities.add({ ...tool, execute: async (args, exec) => {
          this.lifetime.signal.throwIfAborted(); config.workflow?.transport.assertIdentity()
          const result = await execute(args, { ...exec, signal: AbortSignal.any([exec.signal, this.lifetime.signal]) })
          this.lifetime.signal.throwIfAborted(); config.workflow?.transport.assertIdentity()
          return result
        } }))
      }
      const unregisterContext = this.modelCapabilities.contribute(ctx => registerHumanContext(ctx, core))
      this.unregister = () => { unregisterContext(); unregisterTools.reverse().forEach(remove => remove()) }
    } catch (cause) { unregisterTools.reverse().forEach(remove => remove()); await Promise.all([core.close(), this.workflow?.modes.close(), this.workflow?.records.close(), this.workflow?.replica.close(), this.closeAssistants(), this.closeLifecycle(), this.covers?.close(), this.directory?.close()]); this.core = undefined; this.workflow = undefined; throw cause }
  }
  private async closeLifecycle() {
    const current = this.lifecycle; if (!current) return
    current.unsubscribe(); await this.automation?.close(); await Promise.all([current.runtime.close(), current.receiver?.close()]); await current.keys.close()
  }
  private async automationScope(request: AutomationTaskRequest, signal: AbortSignal) {
    const scope = await this.workflowScope(request.scope, signal)
    if (!humanTaskRef(request.taskRef)) throw fail('automation-task-invalid', '自动处理任务引用无效')
    if (!this.automation) throw fail('automation-unsupported', this.automationReason)
    return { scope, runtime: this.automation, active: AbortSignal.any([signal, this.lifetime.signal]) }
  }
  @Remote('automationList')
  async automationList(request: { scope: string; offset?: number }, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      const scope = await this.workflowScope(request.scope, signal), active = AbortSignal.any([signal, this.lifetime.signal])
      if (request.offset !== undefined && (!Number.isSafeInteger(request.offset) || request.offset < 0 || request.offset > 10000)) throw fail('automation-offset-invalid', '任务分页位置无效')
      const page = await this.workflow!.replica.query(scope, { limit: 20, offset: request.offset ?? 0 }, active)
      if (!row(page) || !Array.isArray(page.records) || !row(page.freshness)) throw fail('automation-list-invalid', '任务列表不可用')
      const tasks = []; let fresh = !!page.freshness.fresh
      for (const value of page.records) {
        if (!row(value) || !humanTaskRef(value.taskRef)) continue
        let rounds: unknown[] = []
        if (this.lifecycle) {
          try { const current = await this.lifecycle.runtime.inspectAutomation(scope, value.taskRef as unknown as HumanTaskRef, active)
            rounds = current.rounds.map(r => ({ id: r.id, title: r.title, closesAt: r.closesAt }))
          } catch (cause) { if (/revoked|forbidden|account|generation|unauthori|binding/.test(String((cause as { code?: string })?.code))) throw cause; active.throwIfAborted(); fresh = false }
        }
        const policy = this.automation?.policies(scope).find(p => p.taskRef.taskId === (value.taskRef as HumanTaskRef).taskId)
        tasks.push({ taskRef: value.taskRef, title: value.title, rounds, policy: automationPolicyView(policy ?? null) })
      }
      return { schema: 'human.automation.list.v1', capability: this.automation?.capability() || { supported: false, reason: this.automationReason },
        asOf: page.freshness.asOf, freshness: fresh ? 'online' : 'cached', tasks, nextOffset: page.nextOffset }
    })
  }
  @Remote('workflowReceiptStatus')
  async workflowReceiptStatus(request: AutomationTaskRequest & { offset?: number }, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      const scope = await this.workflowScope(request.scope, signal)
      if (!this.lifecycle) throw fail('receiver-unavailable', '此节点尚未提供持久收件')
      return this.lifecycle.runtime.receiptStatus(scope, request.taskRef, AbortSignal.any([signal, this.lifetime.signal]), request.offset)
    })
  }
  @Remote('automationProposals')
  async automationProposals(request: AutomationTaskRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      const { scope, runtime, active } = await this.automationScope(request, signal)
      return runtime.proposals(scope, request.taskRef, active)
    })
  }
  @Remote('workflowReceiptRetry')
  async workflowReceiptRetry(request: AutomationTaskRequest & { submissionId: string; submissionVersion: number; expectedRevision: number }, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      const scope = await this.workflowScope(request.scope, signal)
      if (!this.lifecycle) throw fail('receiver-unavailable', '此节点尚未提供持久收件')
      return this.lifecycle.runtime.retryReceipt(scope, request.taskRef, request, AbortSignal.any([signal, this.lifetime.signal]))
    })
  }
  @Remote('automationPreview')
  async automationPreview(request: AutomationPreviewRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => { const { scope, runtime, active } = await this.automationScope(request, signal)
      return automationPreviewView(await runtime.preview(scope, request.taskRef, request, active)) })
  }
  @Remote('automationApprove')
  async automationApprove(request: AutomationApproveRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => { const { scope, runtime, active } = await this.automationScope(request, signal)
      const policy = await runtime.approve(scope, request.taskRef, request, active)
      void runtime.drive(this.lifetime.signal).catch(() => {})
      return automationPolicyView(policy) })
  }
  @Remote('automationPause')
  async automationPause(request: AutomationPauseRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => { const { scope, runtime, active } = await this.automationScope(request, signal)
      return automationPolicyView(await runtime.pause(scope, request.taskRef, request.expectedRevision, active)) })
  }
  @Remote('automationStatus')
  async automationStatus(request: AutomationStatusRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => { const { scope, runtime, active } = await this.automationScope(request, signal)
      return runtime.status(scope, request.taskRef, active, request.cursor) })
  }
  @Remote('workflowDraft')
  async workflowDraft(request: HumanActionRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      const active = AbortSignal.any([signal, this.lifetime.signal]), core = await this.use(active)
      if (!this.lifecycle) throw fail('lifecycle-unavailable', '此节点尚未提供任务生命周期')
      const source = core.grantSource(request), generation = await this.claimGeneration(request.scope, active)
      core.assertGeneration(request.scope, request.surfaceId, generation)
      if (source.surface.actions[0].id !== 'workflow-approve' || !source.surface.workflowRef || !source.surface.targetTaskRef)
        throw fail('lifecycle-draft-invalid', '此按钮不是工作流审核入口')
      return this.lifecycle.runtime.preview({ nodeId: this.workflow!.transport.nodeId, sessionId: source.origin.scope, sessionGeneration: generation },
        source.surface.targetTaskRef, source.surface.workflowRef, active)
    })
  }
  /** Owner-only read preview; never claims an action or approves publication.
   * Resolve the asset from the durable Surface / exact cloud draft, not input. */
  @Remote('coverPreview')
  async coverPreview(request: CoverPreviewRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      const active = AbortSignal.any([signal, this.lifetime.signal]), core = await this.use(active)
      if (!row(request) || request.revision !== 1 || !this.covers || !this.workflow) throw fail('cover-preview-invalid', '封面预览不可用')
      const scope = await this.workflowScope(request.scope, active)
      core.assertGeneration(request.scope, request.surfaceId, scope.sessionGeneration)
      const status = core.status(request.scope, request.surfaceId) as { surface: HumanSurface }, surface = status.surface
      let asset: HumanCardAsset | undefined
      if (surface.actions[0].id === 'share') asset = humanCardAsset(surface.cover)
      else if (surface.actions[0].id === 'workflow-approve' && surface.workflowRef?.kind === 'round' && surface.targetTaskRef && this.lifecycle) {
        const preview = await this.lifecycle.runtime.preview(scope, surface.targetTaskRef, surface.workflowRef, active)
        if (row(preview) && row(preview.draft) && row(preview.draft.content)) asset = humanCardAsset(preview.draft.content.cover)
      }
      if (!asset) throw fail('cover-preview-invalid', '此卡没有可公开预览的封面资产')
      const result = await this.covers.preview(scope, asset, request.requestId, active)
      core.assertGeneration(request.scope, request.surfaceId, await this.claimGeneration(request.scope, active))
      return result
    })
  }
  private async closeAssistants() {
    const assistants = this.assistants
    if (!assistants) return
    await Promise.all([assistants.native.close(), assistants.registry.close(), assistants.business.close(), assistants.sessionIntents?.close()])
  }
  private async assistantRegistry(signal: AbortSignal) {
    await this.use(signal)
    if (!this.assistants) throw fail('assistant-unavailable', '此节点尚未提供助手管理能力')
    return this.assistants.registry
  }
  @Remote('assistantCatalog')
  async assistantCatalog(request: {}, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => (await this.assistantRegistry(signal)).catalog(AbortSignal.any([signal, this.lifetime.signal])))
  }
  @Remote('assistantDraft')
  async assistantDraft(request: AssistantDraftRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => {
      const registry = await this.assistantRegistry(signal), { definitionJson, ...input } = request
      if (input.sourceId !== undefined || input.sourceVersion !== undefined) {
        if (!row(request) || !exact(request, ['sourceId', 'sourceVersion'])) throw fail('assistant-draft-invalid', '重新准备安装不能混入其他助手或定义。')
        return registry.redraft({ id: input.sourceId!, version: input.sourceVersion! }, AbortSignal.any([signal, this.lifetime.signal]))
      }
      if (definitionJson !== undefined && (typeof definitionJson !== 'string' || Buffer.byteLength(definitionJson) > 24 * 1024))
        throw fail('assistant-definition-invalid', '助手定义过大或无效')
      return registry.draft({ ...input, ...(definitionJson === undefined ? {} : { definition: JSON.parse(definitionJson) }) }, AbortSignal.any([signal, this.lifetime.signal]))
    })
  }
  @Remote('assistantPreview')
  async assistantPreview(request: AssistantVersionRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => (await this.assistantRegistry(signal)).preview(request, AbortSignal.any([signal, this.lifetime.signal])))
  }
  @Remote('assistantInstall')
  async assistantInstall(request: AssistantInstallRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => (await this.assistantRegistry(signal)).install(request, AbortSignal.any([signal, this.lifetime.signal])))
  }
  @Remote('assistantStatus')
  async assistantStatus(request: AssistantVersionRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => (await this.assistantRegistry(signal)).status(request, AbortSignal.any([signal, this.lifetime.signal])))
  }
  @Remote('assistantSessionPrepare')
  async assistantSessionPrepare(request: { presetId: string; workspaceId?: string; previousAttemptId?: string }, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => {
      await this.assistantRegistry(signal)
      if (!this.assistants?.sessionIntents) throw fail('assistant-session-unavailable', '此节点无法持久核对新建会话；请使用 DSH 原生新会话入口')
      return this.assistants.sessionIntents.prepare(request, AbortSignal.any([signal, this.lifetime.signal]))
    })
  }
  @Remote('assistantSessionStatus')
  async assistantSessionStatus(request: { attemptId: string } | { presetId: string; workspaceId?: string }, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      await this.assistantRegistry(signal)
      if (!this.assistants?.sessionIntents) throw fail('assistant-session-unavailable', '此节点无法持久核对新建会话；请使用 DSH 原生会话列表')
      return this.assistants.sessionIntents.status(request, AbortSignal.any([signal, this.lifetime.signal]))
    })
  }
  private async use(signal: AbortSignal): Promise<HumanToolsCore> {
    signal.throwIfAborted()
    if (!this.ready || this.lifetime.signal.aborted) throw disabled()
    await waitForReady(this.ready, AbortSignal.any([signal, this.lifetime.signal]))
    signal.throwIfAborted()
    if (this.lifetime.signal.aborted || !this.core) throw disabled()
    this.workflow?.transport.assertIdentity()
    return this.core
  }
  private readResult(operation: () => Promise<unknown>): Promise<HumanResult> { return this.result(operation, false) }
  private async result(operation: () => Promise<unknown>, mutation = true): Promise<HumanResult> {
    try {
      if (mutation) await hostFeatureAccess(this.host).assert('group_assistant')
      const value = await operation()
      this.lifetime.signal.throwIfAborted(); this.workflow?.transport.assertIdentity()
      return { ok: true, valueJson: JSON.stringify(value) }
    }
    catch (cause) { return { ok: false, error: { code: typeof (cause as { code?: unknown })?.code === 'string'
      ? (cause as { code: string }).code : 'human-tools-unavailable', message: cause instanceof Error ? cause.message : '群任务暂不可用' } } }
  }
  /** Synchronous bounded lookup used identically by history and live projection. */
  present(scope: string, callId: string): HumanSurface | undefined {
    const session = (this.host.get('sessions') as SessionStore | undefined)?.get(scope as SessionId)
    return this.core?.forResult(scope, callId, session ? String(session.header.createdAt) : undefined)
  }
  /** Host-only cold-history barrier. Shares the one ledger load; cancelling a
   * reader never cancels initialization or another reader. Optional failure
   * must not hide the ordinary history, and adds no retry or polling. */
  async prepareProjection(signal: AbortSignal): Promise<boolean> {
    try { await this.use(signal); return true }
    catch { signal.throwIfAborted(); return false }
  }
  @Remote('capabilities')
  async capabilities(request: { scope: string }, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      await this.use(signal)
      const manifest = this.workflow?.modes.manifest()
      let groupAllowed = false
      try { const access = hostFeatureAccess(this.host); await access.refresh(); groupAllowed = access.grant('group_assistant').allowed } catch {}
      // Phone action discovery is a readiness projection, not the Agent's
      // capability documentation. Keep it independent of growing contracts,
      // tool descriptions and Skill text. Full details remain discoverable
      // through human_capabilities and the exact mode preview endpoints.
      return { schema: 'human.tools.v1', enabled: groupAllowed, shareTest: groupAllowed, members: groupAllowed, remind: groupAllowed,
        ...(manifest ? { workflow: { schema: 'human.capabilities.status.v1', nodeId: manifest.nodeId, version: manifest.version,
          statusMeaning: 'node-implementation-not-device-verification-or-authorization',
          capabilities: manifest.capabilities.map(({ id, version, status, ownerApproval, reason }) =>
            ({ id, version, status, ownerApproval, ...(reason !== undefined ? { reason } : {}) })) } } : {}) }
    })
  }
  @Remote('sourceGrant')
  async sourceGrant(request: HumanActionRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => {
      const active = AbortSignal.any([signal, this.lifetime.signal]), core = await this.use(active)
      if (!this.workflow) throw fail('workflow-unavailable', '此节点尚未连接群任务服务')
      const source = core.grantSource(request), generation = await this.claimGeneration(request.scope, active)
      core.assertGeneration(request.scope, request.surfaceId, generation)
      const shared = source.surface.targetTaskRef && await this.directory?.access({ nodeId: this.workflow.transport.nodeId,
        sessionId: request.scope, sessionGeneration: generation }, source.surface.targetTaskRef, active)
      const grant = await this.workflow.transport.request('grant', { scope: source.origin.scope, sessionGeneration: generation,
        surfaceId: request.surfaceId, attemptId: request.attemptId, surface: source.surface, ...(shared ? { workspaceRef: shared.workspaceRef } : {}) }, active)
      active.throwIfAborted(); this.workflow.transport.assertIdentity()
      if (!row(grant) || grant.schema !== 'human.source.grant.v1' || typeof grant.sourceGrant !== 'string' || grant.sourceGrant.length > 4096
        || !Number.isSafeInteger(grant.expiresAt) || Number(grant.expiresAt) <= Date.now()) throw fail('workflow-response-invalid', '任务来源凭证无效')
      await this.workflow.replica.keepDiscovering(Number(grant.expiresAt) + WORKFLOW_DRAFT_TTL_MS, active)
      return grant
    })
  }
  private async workflowScope(scope: string, signal: AbortSignal): Promise<WorkflowScope> {
    await this.use(signal)
    if (!this.workflow) throw fail('workflow-unavailable', '此节点尚未启用群任务模式')
    if (typeof scope !== 'string' || !scope.trim() || scope.length > 256) throw originUnavailable()
    const sessionGeneration = await this.claimGeneration(scope, signal)
    this.workflow.transport.assertIdentity(); signal.throwIfAborted(); this.lifetime.signal.throwIfAborted()
    return { nodeId: this.workflow.transport.nodeId, sessionId: scope, sessionGeneration }
  }
  @Remote('modeList')
  async modeList(request: { scope: string }, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => { const scope = await this.workflowScope(request.scope, signal); return this.workflow!.modes.list(scope) })
  }
  @Remote('modePreview')
  async modePreview(request: ModeVersionRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => { const scope = await this.workflowScope(request.scope, signal)
      return this.workflow!.modes.preview(scope, { id: request.id, version: request.version }, AbortSignal.any([signal, this.lifetime.signal])) })
  }
  @Remote('modeApprove')
  async modeApprove(request: ModeApprovalRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => { const scope = await this.workflowScope(request.scope, signal), { scope: _scope, ...approval } = request
      return this.workflow!.modes.approve(scope, approval, AbortSignal.any([signal, this.lifetime.signal])) })
  }
  @Remote('modeRollback')
  async modeRollback(request: ModeApprovalRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => { const scope = await this.workflowScope(request.scope, signal), { scope: _scope, ...approval } = request
      return this.workflow!.modes.rollback(scope, approval, AbortSignal.any([signal, this.lifetime.signal])) })
  }
  @Remote('claim')
  async claim(request: HumanActionRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.result(async () => {
      const claimSignal = AbortSignal.any([signal, this.lifetime.signal])
      const core = await this.use(claimSignal)
      // Check our own bounded scope first, before querying any host directory.
      core.status(request.scope, request.surfaceId)
      const generation = await this.claimGeneration(request.scope, claimSignal)
      claimSignal.throwIfAborted()
      core.assertGeneration(request.scope, request.surfaceId, generation)
      return core.claim(request, claimSignal)
    })
  }
  /** A missing live Session is not evidence that its durable generation still
   * exists. Query headers only; never acquire a Session/Agent writer to claim. */
  private async workspaceHeader(scope: string, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    const sessions = this.host.get('sessions') as SessionStore | undefined, live = sessions?.get(scope as SessionId)
    if (live) return structuredClone(live.header)
    const query = this.host.get('sessionQuery') as any
    const result = typeof query?.filterSessions === 'function' ? await query.filterSessions([{ kind: 'id', values: [scope] }], signal)
      : typeof query?.listSessions === 'function' ? await query.listSessions(signal) : undefined
    signal.throwIfAborted()
    if (!Array.isArray(result)) throw fail('workspace-source-unavailable', '宿主不能只读核对来源会话，请回到来源会话后重试')
    const matches = result.filter(value => row(value) && row(value.header) && value.header.id === scope)
    if (matches.length !== 1) throw fail('workspace-source-unavailable', '来源会话已删除或身份不明确')
    const current = sessions?.get(scope as SessionId)
    if (current && (current.header.createdAt !== matches[0].header.createdAt || current.header.cwd !== matches[0].header.cwd))
      throw fail('workspace-source-unavailable', '核对期间来源会话已变更')
    return structuredClone(matches[0].header)
  }
  private async claimGeneration(scope: string, signal: AbortSignal): Promise<string> {
    try {
      signal.throwIfAborted()
      const sessions = this.host.get('sessions') as SessionStore | undefined
      const session = sessions?.get(scope as SessionId)
      if (session) return headerGeneration(session.header, scope)
      // These optional public APIs return SessionRecord[] with a cloned header.
      // Older hosts keep working for live sessions without a new SDK import.
      const query = this.host.get('sessionQuery') as {
        filterSessions?: (filters: readonly { kind: 'id'; values: readonly string[] }[], signal: AbortSignal) => Promise<unknown>
        listSessions?: (signal: AbortSignal) => Promise<unknown>
      } | undefined
      let pending: Promise<unknown>
      if (typeof query?.filterSessions === 'function') pending = query.filterSessions([{ kind: 'id', values: [scope] }], signal)
      else if (typeof query?.listSessions === 'function') pending = query.listSessions(signal)
      else throw originUnavailable()
      const rows = await waitForReady(Promise.resolve(pending), signal)
      signal.throwIfAborted()
      if (!Array.isArray(rows) || rows.some(row => !object(row) || !object(row.header) || typeof row.header.id !== 'string')) throw originUnavailable()
      const matches = rows.filter(row => row.header.id === scope)
      if (matches.length !== 1) throw originUnavailable()
      const generation = headerGeneration(matches[0].header, scope)
      // A native activation during the read must agree with the observed header.
      const current = sessions?.get(scope as SessionId)
      if (current && headerGeneration(current.header, scope) !== generation) throw originUnavailable()
      return generation
    } catch {
      signal.throwIfAborted()
      throw originUnavailable()
    }
  }
  @Remote('ack')
  async ack(request: HumanAckWireRequest, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      const active = AbortSignal.any([signal, this.lifetime.signal]), receipt = await (await this.use(active)).ack(request, active)
      if (this.workflow && request.actionId === 'share' && ['success', 'unknown'].includes(receipt.outcome)) {
        // Also cover a late native result and pre-upgrade ledgers which never
        // retained a grant intent. This is only read-only discovery, not replay.
        // Authoritative sync time, never this local clock, decides retirement.
        await this.workflow.replica.keepDiscovering(Date.now() + WORKFLOW_SOURCE_GRANT_TTL_MS + WORKFLOW_DRAFT_TTL_MS, active)
      }
      return receipt
    })
  }
  @Remote('status')
  async status(request: { scope: string; surfaceId: string }, signal: AbortSignal): Promise<HumanResult> {
    return this.readResult(async () => {
      const active = AbortSignal.any([signal, this.lifetime.signal]), core = await this.use(active)
      // Resolve the saved source before inspecting the host; unrelated or
      // fabricated status reads cannot probe its session directory.
      core.status(request.scope, request.surfaceId)
      return core.reconcileStatus(request.scope, request.surfaceId, await this.claimGeneration(request.scope, active), active)
    })
  }
}

function disabled(): Error & { code: string } {
  return Object.assign(new Error('此节点尚未启用群任务功能'), { code: 'human-tools-disabled' })
}

// Existing task facts, local files and diagnostics remain readable. Everything
// else, including any newly added tool, defaults to feature-gated execution.
const SAFE_GROUP_READ_TOOLS = new Set(['human_capabilities', 'human_capability_catalog', 'human_capability_get',
  'human_task_list', 'human_task_get', 'human_task_recipients', 'human_task_lifecycle', 'human_submission_analysis_list',
  'human_submission_image', 'human_submission_file', 'human_private_update_status', 'human_automation_rules',
  'human_assistant_catalog', 'human_assistant_get', 'human_assistant_work_get', 'human_mode_list', 'human_mode_get',
  'human_workflow_get', 'human_workflow_list', 'human_workspace_directory'])

function originUnavailable(): Error & { code: string } {
  return Object.assign(new Error('无法确认原会话身份，请在电脑端确认会话仍然存在后重试'), { code: 'human-origin-unavailable' })
}

function headerGeneration(header: unknown, scope: string): string {
  if (!object(header) || header.id !== scope || !Number.isSafeInteger(header.createdAt) || Number(header.createdAt) < 0) throw originUnavailable()
  return String(header.createdAt)
}

function waitForReady<T>(ready: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort)
    const abort = () => { cleanup(); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    ready.then(value => { cleanup(); resolve(value) }, cause => { cleanup(); reject(cause) })
    if (signal.aborted) abort()
  })
}
