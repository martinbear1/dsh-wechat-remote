/** Shared native preset declaration, retained-scope and preview contracts. */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { assistantDefinition, assistantGuidance, legacyAssistantGuidanceV1, legacyAssistantGuidanceV2, legacyAssistantGuidanceV3, legacyAssistantGuidanceV4, legacyAssistantGuidanceV5, type AssistantDefinition } from './definition.js'
import type { NativeAssistantPreview } from './types.js'
import { HUMAN_WORKFLOW_SKILL } from '../human-workflow/dsh-skill.js'
import { groupToolAvailability, type GroupToolAvailability } from '../human-tools/availability.js'

export type Row = Record<string, unknown>
export interface Host { get(name: string): unknown }
export interface Presets {
  readonly defaultId: string
  list(): Promise<unknown>
  readDocument(id: string): Promise<unknown>
  compositionInventory(): Promise<unknown>
  acquireScope?(id: string): Promise<{ key: object; [Symbol.asyncDispose](): Promise<void> }>
}
/** Native YAML reader is injectable for hosts with bundled module resolution.
 * It reads native declarations only; no model supplies YAML to this boundary. */
export interface NativePresetCodec { load(content: string): unknown }
export const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value)
/** Only errors constructed here have wording safe for catalog projection.
 * Native fs/module/service failures may contain private host paths or config. */
export class NativeAdapterError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
export const error = (code: string, message: string) => new NativeAdapterError(code, message)
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export const idValid = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}(?![\s\S])/.test(value)
export const moduleName = '@deepseek-ai/dsh-agent-preset'
const personaName = '@deepseek-ai/dsh-persona'
export const COLLABORATION_COMPONENT_ID = 'harness-collaboration'
const collaborationModules = ['dsh-wechat-remote/collaboration', '@harness-remote/dsh-wechat-remote/collaboration'] as const
/** The Desktop bundle contains this core under native/. Its public outer
 * self-reference must be used by separately installed preset packages; the CLI
 * core instead owns its scoped npm name. Never infer this from another profile. */
export function nativeCollaborationModule(): typeof collaborationModules[number] {
  try {
    const own = realpathSync(new URL('../collaboration.js', import.meta.url))
    const resolve = createRequire(import.meta.url).resolve
    for (const candidate of collaborationModules) {
      try { if (realpathSync(resolve(candidate)) === own) return candidate }
      catch { /* Absent export or another package is not this component. */ }
    }
  } catch { /* Unavailable own module is reported without filesystem details. */ }
  throw error('assistant-native-unavailable', '无法核对群协作组件的安装来源')
}
/** Check the actual retained native preset scope, never host-global tools or
 * skills and never an Agent creation. Startup probes must not call this: a
 * collaboration component can still be waiting for its shared service. */
export async function nativeAssistantCapabilityState(host: Host, presetId: string, signal: AbortSignal): Promise<GroupToolAvailability> {
  const presets = host.get('agentPresets') as Presets | undefined
  const skills = host.get('skills') as { get?(name: string, lookup: { scope: object; signal: AbortSignal }): Promise<any> } | undefined
  if (!presets?.acquireScope || !skills?.get) return 'unknown'
  let lease: Awaited<ReturnType<NonNullable<Presets['acquireScope']>>> | undefined
  try {
    signal.throwIfAborted(); lease = await presets.acquireScope(presetId); signal.throwIfAborted()
    const skill = await skills.get('human-workflow', { scope: lease.key, signal })
    signal.throwIfAborted()
    if (skill?.content !== HUMAN_WORKFLOW_SKILL.content || skill?.provider !== HUMAN_WORKFLOW_SKILL.provider
      || skill?.invocation?.modelInvocable !== true) return 'unknown'
    return groupToolAvailability(host, lease.key, ['human_capabilities', 'human_assistant_catalog'])
  } catch { signal.throwIfAborted(); return 'unknown' }
  finally { await lease?.[Symbol.asyncDispose]() }
}
const boundedText = (value: unknown, bytes: number): value is string => typeof value === 'string' && Buffer.byteLength(value) <= bytes
function plainTree(value: unknown, depth = 0, budget = { count: 0 }, ancestors = new Set<object>()): unknown {
  if (++budget.count > 12_000 || depth > 24) throw error('assistant-base-unsupported', '基础预设结构过大或过深')
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || !value || ancestors.has(value)) throw error('assistant-base-unsupported', '基础预设不是有界声明数据')
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw error('assistant-base-unsupported', '基础预设含不支持的 YAML 类型')
  ancestors.add(value)
  const result = Array.isArray(value) ? value.map(item => plainTree(item, depth + 1, budget, ancestors))
    : Object.fromEntries(Object.keys(value).sort().map(key => {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) throw error('assistant-base-unsupported', '基础预设含保留字段')
      return [key, plainTree((value as Row)[key], depth + 1, budget, ancestors)]
    }))
  ancestors.delete(value)
  return result
}
export const canonical = (value: unknown) => JSON.stringify(plainTree(value))
export const nativeAssistantCompositionDigest = (value: unknown) => digest(canonical(value))
function rows(value: unknown): Row[] {
  const parsed = plainTree(value)
  if (!Array.isArray(parsed) || parsed.length > 128) throw error('assistant-base-unsupported', '基础预设必须是有界插件声明列表')
  const seen = new Set<string>()
  for (const item of parsed) {
    if (!isRow(item) || typeof item.name !== 'string' || !/^(?:@[a-z0-9-]+\/[a-z0-9._/-]+|[a-z0-9][a-z0-9._/-]*|cordis:group)$/.test(item.name)
      || item.name.startsWith('.') || item.name.includes('..') || item.name.startsWith('/')
      || typeof item.id !== 'string' || !item.id || seen.has(item.id)) throw error('assistant-base-unsupported', '基础预设含相对模块、重复 ID 或不支持的声明')
    seen.add(item.id)
    if (item.group === true) rows(item.config)
  }
  return parsed as Row[]
}
export function parseNativeAssistantBase(codec: NativePresetCodec, document: unknown, expected: string): Row[] {
  if (!isRow(document) || document.agentPreset !== expected || !boundedText(document.content, 256 * 1024)) throw error('assistant-base-unsupported', '原生基础预设读取结果无效')
  // readDocument uses dump(noRefs:true). Refuse alias/anchor tokens before
  // parsing anyway, instead of allowing an alias graph to amplify work.
  if (/(?:^|[\s,[{])(?:&|\*)[A-Za-z0-9_-]+/m.test(document.content)) throw error('assistant-base-unsupported', '基础预设包含不支持的 YAML 引用')
  const parsed = rows(codec.load(document.content))
  if (Buffer.byteLength(canonical(parsed)) > 256 * 1024) throw error('assistant-base-unsupported', '基础预设声明过大')
  return parsed
}
/** Structural validation is also used for old, already approved artifacts.
 * Do not apply today's authoring rules or rewrite their persisted persona. */
function nativePersona(result: Row[]): Row {
  const personas: Row[] = []
  function scan(list: Row[], nested: boolean) {
    for (const row of list) {
      if (row.name === personaName) {
        if (nested) throw error('assistant-base-unsupported', '嵌套 persona 不能安全派生职业预设')
        personas.push(row)
      }
      if (row.group === true) scan(row.config as Row[], true)
    }
  }
  scan(result, false)
  if (personas.length !== 1) throw error('assistant-base-unsupported', '基础预设必须含一个明确的原生 persona')
  const persona = personas[0]!, config = persona.config
  if (!isRow(config) || typeof config.prefix !== 'string' || config.suffix !== undefined && typeof config.suffix !== 'string'
    || config.complete === true || config.includeRuntimeContext === false || persona.disabled !== undefined && persona.disabled !== false)
    throw error('assistant-base-unsupported', '基础 persona 不能隐藏原生规则或运行上下文')
  return persona
}
const stockCodingIdentity = 'You are a coding agent powered by the {{model}} model.'
const neutralAssistantIdentity = 'You are an AI assistant powered by the {{model}} model.'
export function collaborationComposition(plugins: Row[]): Row | undefined {
  let found: Row | undefined
  function scan(list: Row[], nested = false) {
    for (const item of list) {
      if (item.id === COLLABORATION_COMPONENT_ID || collaborationModules.includes(item.name as typeof collaborationModules[number])) {
        if (found || nested || item.id !== COLLABORATION_COMPONENT_ID || !collaborationModules.includes(item.name as typeof collaborationModules[number])
          || Object.keys(item).sort().join() !== 'id,name') throw error('assistant-base-unsupported', '群协作组件声明重复或不是受支持的原生组合')
        found = item
      }
      if (item.group === true) scan(item.config as Row[], true)
    }
  }
  scan(plugins); return found
}
export function transformNativeAssistantBase(base: Row[], definition: AssistantDefinition): Row[] {
  const result = rows(base), persona = nativePersona(result), config = persona.config as Row
  let prefix = config.prefix as string
  // Our exported professional presets are results, not reusable native bases.
  // Otherwise selecting a teacher as a project assistant's base stacks two
  // approved roles. This check is for NEW authoring, not historical recovery.
  if (/^(?:职业助手工作方法 v\d+：|这是主人批准的职业助手工作方法，不增加任何宿主或云端权限。)/m.test(prefix))
    throw error('assistant-base-derived', '请选择原生基础预设，不要从已有职业助手叠加另一份身份')
  // Only replace the exact upstream stock identity at the start. Preserve all
  // remaining deployment policy, variables, suffix, tools and runtime context.
  // Unknown custom instructions must never be discarded by a broad regex.
  if (prefix === stockCodingIdentity || prefix.startsWith(stockCodingIdentity + '\n') || prefix.startsWith(stockCodingIdentity + '\r\n'))
    prefix = neutralAssistantIdentity + prefix.slice(stockCodingIdentity.length)
  persona.config = { ...config, prefix: `${prefix}\n\n${assistantGuidance(definition)}`, complete: false, includeRuntimeContext: true }
  if (!collaborationComposition(result)) result.push({ id: COLLABORATION_COMPONENT_ID, name: nativeCollaborationModule() })
  return result
}
/** Validate a persisted plan before a core accepts it from its local ledger.
 * This is structural integrity, NOT owner approval or proof that the inherited
 * composition is still current. install additionally rebuilds from the native
 * registry; the caller still owns signed/expiring explicit approval. */
export function validateNativeAssistantPreview(value: unknown): NativeAssistantPreview {
  const invalid = () => error('assistant-native-preview-invalid', '原生安装预览无效或内容已变化')
  const keys = ['schema', 'presetId', 'basePreset', 'bundleName', 'rowId', 'definition', 'baseDigest', 'patchDigest', 'patch', 'profileFingerprint', 'defaultPreset', 'warnings']
  if (!isRow(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))
    || value.schema !== 'assistant.native.preview.v1' || !idValid(value.presetId)
    || value.rowId !== `harness-assistant-${value.presetId}` || value.bundleName !== `@harness-remote-assistants/${value.presetId}`
    || !boundedText(value.patch, 384 * 1024) || digest(value.patch) !== value.patchDigest
    || typeof value.baseDigest !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/.test(value.baseDigest)
    || typeof value.profileFingerprint !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/.test(value.profileFingerprint)
    || typeof value.defaultPreset !== 'string' || !value.defaultPreset || value.defaultPreset.length > 128
    || !Array.isArray(value.warnings) || value.warnings.length > 12 || value.warnings.some(item => !boundedText(item, 2048))) throw invalid()
  try {
    const definition = assistantDefinition(value.definition)
    if (definition.basePreset !== value.basePreset) throw invalid()
    const patch: unknown = JSON.parse(value.patch)
    if (!Array.isArray(patch) || patch.length !== 1 || !isRow(patch[0]) || Object.keys(patch[0]).join() !== 'insert'
      || !Array.isArray(patch[0].insert) || patch[0].insert.length !== 1) throw invalid()
    const item = patch[0].insert[0]
    if (!isRow(item) || Object.keys(item).sort().join() !== 'config,id,name' || item.id !== value.rowId || item.name !== moduleName
      || !isRow(item.config) || Object.keys(item.config).sort().join() !== 'description,id,name,plugins'
      || item.config.id !== value.presetId || item.config.name !== definition.name || item.config.description !== definition.description) throw invalid()
    const plugins = rows(item.config.plugins), persona = nativePersona(plugins)
    // Older approved plans have no component. Preserve their exact bytes;
    // fresh verification reports that explicit migration is needed.
    collaborationComposition(plugins)
    if (!persona || !isRow(persona.config) || typeof persona.config.prefix !== 'string'
      || persona.config.complete !== false || persona.config.includeRuntimeContext !== true) throw invalid()
    const prefix = persona.config.prefix
    if (![assistantGuidance(definition), legacyAssistantGuidanceV5(definition), legacyAssistantGuidanceV4(definition), legacyAssistantGuidanceV3(definition), legacyAssistantGuidanceV2(definition), legacyAssistantGuidanceV1(definition)]
      .some(guidance => prefix.endsWith(`\n\n${guidance}`))) throw invalid()
    return structuredClone(value) as unknown as NativeAssistantPreview
  } catch { throw invalid() }
}
export async function nativeAssistantCodec(anchor: string): Promise<NativePresetCodec> {
  const hostRequire = createRequire(anchor)
  const includePath = hostRequire.resolve('@deepseek-ai/cordis-plugin-include')
  const include = await import(pathToFileURL(includePath).href) as { parseEntryYaml?: (text: string) => unknown; entryListSchema?: unknown }
  if (typeof include.parseEntryYaml === 'function') return { load: include.parseEntryYaml }
  if (!include.entryListSchema) throw error('assistant-native-unavailable', '宿主不提供原生声明解析器')
  const yaml = createRequire(includePath)('js-yaml') as { load(text: string, options: { schema: unknown }): unknown }
  if (typeof yaml.load !== 'function') throw error('assistant-native-unavailable', '宿主不提供原生声明解析器')
  return { load: content => yaml.load(content, { schema: include.entryListSchema }) }
}
