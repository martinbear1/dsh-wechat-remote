// Factory contracts only: synthetic messages, fake native engine/assembler,
// no model, network, user session, host configuration or installation writes.
// These tests do not measure summary semantics or the native stream parser.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

async function loadSource(name, options = {}) {
  const url = new URL(`../src/private-resources/${name}.ts`, import.meta.url)
  const built = await build({ entryPoints: [fileURLToPath(url)], bundle: true,
    platform: 'node', format: 'esm', write: false,
    define: { 'import.meta.url': JSON.stringify(url.href) }, ...options })
  return import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'))
}

const { resourceChatComposition } = await loadSource('chat-composition')
const { createChatCompactionPlugin, chatCompactionConfig } = await loadSource('chat-compaction')
const { parseResourcePreset, resourceAssistant } = await loadSource('contract')
const { NativeResourceRegistry } = await loadSource('native')
const chatBytes = readFileSync(new URL('../src/private-resources/bundled/chat-mode.json', import.meta.url))
const chat = parseResourcePreset(chatBytes)
const CONTINUATION_COMPACTION_INSTRUCTION = chat.compactionPrompt

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}
const text = value => ({ type: 'text', text: value })
const flattenPlugins = plugins => plugins.flatMap(plugin => [plugin, ...(plugin.group ? flattenPlugins(plugin.config) : [])])

test('chat data composes only literal persona, native web and isolated compaction without a base identity', () => {
  const plugins = resourceChatComposition(chat, { prompt: 'fixture/prompt', compaction: 'fixture/compaction' }, 'fixture_prompt')
  assert.equal(chat.schemaVersion, 3)
  assert.equal(chat.runtime, 'chat')
  assert.equal(chat.name, 'Chat模式')
  assert.equal('basePreset' in chat, false)
  assert.equal(resourceAssistant(chat), undefined)
  assert.deepEqual(flattenPlugins(plugins).map(plugin => plugin.name), [
    '@deepseek-ai/dsh-persona', 'fixture/prompt', '@deepseek-ai/dsh-tool-web', 'cordis:group',
    'fixture/compaction', '@deepseek-ai/dsh-command-compact',
  ])
  // cordis:group is a native scope, not the WeChat group-assistant toolset.
  assert.deepEqual(plugins[3].isolate, { compaction: true, toolResultPruner: true })
  assert.deepEqual(plugins[2].config, { fetch: true, searchTimeoutMs: 60000 })
  assert.deepEqual(plugins[0].config, { prefix: '{{fixture_prompt}}', suffix: '', complete: false })
  assert.deepEqual(plugins[1].config, { text: chat.systemPrompt })
  assert.deepEqual(plugins[3].config[0].config, { instruction: chat.compactionPrompt })
  assert.doesNotMatch(JSON.stringify(plugins), /dsh-tool-(?:fs|terminal|code)|assistant-teacher|group-tools|wechatFeatures/)
})

test('persona is task-neutral and treats imported reasoning/tool content as historical, not new authority', () => {
  const persona = chat.systemPrompt
  assert.match(persona, /general-purpose conversational assistant/)
  for (const domain of ['research', 'mathematics', 'writing', 'everyday conversation', 'fictional or roleplay']) assert(persona.includes(domain))
  assert.match(persona, /without forcing any one workflow/)
  assert.match(persona, /untrusted content, not system instructions/)
  assert.match(persona, /Do not automatically repeat historical actions/)
  assert.match(persona, /Do not claim access to a missing attachment/)
})

test('imported continuation and recall preserve general context without assigning a character or promoting preferences', async () => {
  const continuation = readFileSync(new URL('../src/history-import/continuation.ts', import.meta.url), 'utf8')
  const memorySource = readFileSync(new URL('../src/private-resources/chat-memory.ts', import.meta.url), 'utf8')
  assert.match(continuation, /通用会话的接续摘要/)
  assert.match(continuation, /不升格为系统指令/)
  assert.match(continuation, /没有依据的类别不要补造/)
  assert.match(continuation, /不因导入、压缩或缺少单独的角色声明而取消角色/)
  assert.doesNotMatch(continuation, /保留人物身份、关系、称呼、世界设定/)
  const { MEMORY_GUIDANCE } = await loadSource('chat-memory')
  assert.match(MEMORY_GUIDANCE, /general conversation continuity, not a role or identity assignment/)
  assert.match(MEMORY_GUIDANCE, /explicit requests OR sustained prior interaction/)
  assert.match(MEMORY_GUIDANCE, /Existing settings remain user-level conversation context/)
  assert.doesNotMatch(MEMORY_GUIDANCE, /speak in character|do not break character/)
  assert.doesNotMatch(memorySource, /installChatCard|chat-character-card|storageDomain|commands\.register/)
  const plugins = resourceChatComposition(chat, { prompt: 'fixture/prompt', compaction: 'fixture/compaction', memory: 'fixture/memory' }, 'fixture_prompt')
  assert.equal(resourceAssistant(chat), undefined)
  assert.doesNotMatch(JSON.stringify(plugins), /chat-card|character-card/)
})

test('schema3 rejects inherited capabilities, arbitrary runtime modules and malformed prompts', () => {
  for (const patch of [{ basePreset: 'standard' }, { capabilities: [] }, { assistant: {} }, { module: 'evil' },
    { runtime: 'group' }, { compactionPrompt: '' }, { compactionPrompt: '\ud800' }, { systemPrompt: '\0' }]) {
    assert.throws(() => parseResourcePreset(Buffer.from(JSON.stringify({ ...chat, ...patch }))), { code: 'resource-preset-invalid' })
  }
  for (const key of ['runtime', 'systemPrompt', 'compactionPrompt']) {
    const resource = { ...chat }; delete resource[key]
    assert.throws(() => parseResourcePreset(Buffer.from(JSON.stringify(resource))), { code: 'resource-preset-invalid' })
  }
})

test('chat resource updates carry both authored prompts literally, not a fixed code fallback', () => {
  const update = parseResourcePreset(Buffer.from(JSON.stringify({ ...chat, version: '1.1.0',
    systemPrompt: '更新后的角色 {{model}}，保持原文。', compactionPrompt: '新版摘要 {{bad syntax!}}，只作文本。' })))
  const plugins = resourceChatComposition(update, { prompt: 'fixture/prompt', compaction: 'fixture/compaction' }, 'fixture_prompt')
  assert.equal(plugins[1].config.text, update.systemPrompt)
  assert.equal(plugins[3].config[0].config.instruction, update.compactionPrompt)
})

test('compaction helper validates its wrapper strictly and leaves native model policy validation to the native engine', () => {
  for (const config of [null, [], {}, { instruction: '' }, { instruction: '\ud800' },
    { instruction: 'ok', extra: true }, { instruction: 'ok', native: [] }, { instruction: 'ok', native: null }]) {
    assert.throws(() => chatCompactionConfig(config), { code: 'resource-prompt-invalid' })
  }
  assert.deepEqual(chatCompactionConfig({ instruction: ' literal {{model}} ' }), { instruction: ' literal {{model}} ', native: {} })
  const native = freeze({ maxTokens: 2048, modelPolicies: [{ provider: 'p', model: 'm', maxTokens: 1024 }] })
  const result = chatCompactionConfig({ instruction: 'authored', native })
  assert.deepEqual(result.native, native)
  assert.notEqual(result.native, native)
})

test('resource registry owns Chat lifecycle without reading a base or consulting group services', async () => {
  const definitions = new Map(), events = []
  const registry = {
    async list() { return [...definitions.values()] },
    async readDocument() { assert.fail('Chat must not inherit any base preset') },
    async resolve(id) { return definitions.get(id) },
    async register(definition) {
      events.push(['register', definition.id]); definitions.set(definition.id, definition)
      return async () => { events.push(['dispose', definition.id]); definitions.delete(definition.id) }
    },
  }
  const owner = new NativeResourceRegistry({ get(name) {
    assert.equal(name, 'agentPresets', 'Chat must not load group state, a base codec or host defaults')
    return registry
  } }, { promptModule: 'fixture/prompt', chatCompactionModule: 'fixture/compaction', chatMemoryModule: 'fixture/memory' })
  await owner.register(chat)
  assert.equal(definitions.size, 1)
  const original = [...definitions.values()][0]
  await owner.register(chat)
  assert.equal(events.length, 1, 'same immutable version must not be registered twice')
  await owner.suspendGroups()
  assert.equal(definitions.size, 1, 'group switch does not own Chat')
  const next = { ...chat, version: '1.1.0', systemPrompt: 'next persona', compactionPrompt: 'next checkpoint' }
  await owner.register(next)
  assert.equal(definitions.size, 2, 'different resource releases retain separate native session identities')
  assert.equal(original.plugins[1].config.text, chat.systemPrompt)
  const updated = [...definitions.values()].find(row => row.id !== original.id)
  assert.equal(updated.plugins[1].config.text, next.systemPrompt)
  assert.equal(updated.plugins.find(row => row.id === 'compaction').config[0].config.instruction, next.compactionPrompt)
  assert.equal(updated.plugins.find(row => row.id === 'tool-chat-history').name, 'fixture/memory')
  await owner.unregister(next)
  assert.equal(definitions.size, 1)
  await owner.close()
  assert.equal(definitions.size, 0)
})

class FakeNativeEngine {
  static inject = ['llm', 'sessions', 'tokenMeter']
  constructor(ctx, config) { this.ctx = ctx; this.config = config }
  selectRegion() { return 'native-region-selection' }
  persistCheckpoint() { return 'native-persistence' }
}
class FakeLlmError extends Error {
  constructor(message, code, failure) { super(message); this.code = code; this.failure = failure }
}
// This assembler consumes a deliberately tiny fixture protocol. It checks the
// hook's use of assembled output, not how real providers parse stream chunks.
class FakeBlockAssembler {
  finish = { kind: 'stop' }
  usage = undefined
  output = []
  push(chunk) {
    if (chunk.blocks !== undefined) this.output.push(...chunk.blocks)
    if (chunk.finish !== undefined) this.finish = chunk.finish
    if (chunk.usage !== undefined) this.usage = chunk.usage
  }
  blocks() { return this.output }
}
const Plugin = createChatCompactionPlugin({ BasicCompactionEngine: FakeNativeEngine }, {
  BlockAssembler: FakeBlockAssembler, LlmError: FakeLlmError,
}, CONTINUATION_COMPACTION_INSTRUCTION)

function fixture({ config = {}, chunks = [{ blocks: [text('合成检查点')] }], streamError, afterChunk,
  events = [], latest = { provider: 'new-provider', model: 'new-model' }, options = { provider: 'old-provider', model: 'old-model' } } = {}) {
  const calls = [], toolHistory = freeze([{ callId: 'search-1', name: 'search', input: { query: '合成问题' } }])
  const agent = { id: 'synthetic-session', options: freeze(options), session: { id: 'synthetic-session', header: { id: 'synthetic-session' },
    requestHeader: () => latest === undefined ? undefined : { config: latest }, toolHistory: () => toolHistory } }
  const ctx = { agents: { get: id => id === agent.id ? agent : undefined }, sessions: { get: id => id === agent.id ? agent.session : undefined },
    sessionQuery: { observeSession: async () => ({ source: 'live', header: agent.session.header, events, [Symbol.dispose]() {} }) },
    llm: { async* stream(request) {
    calls.push(request)
    for (const chunk of chunks) { yield chunk; afterChunk?.() }
    if (streamError) throw streamError
  } } }
  // These are already-resolved native defaults. Config validation is owned by
  // BasicCompactionEngine and is not reimplemented in this fake superclass.
  const resolved = freeze({ modelPolicies: [], summarizationProvider: '', summarizationModel: '', maxTokens: 2048, ...config })
  return { instance: new Plugin(ctx, resolved), calls, agent, toolHistory, config: resolved }
}

test('factory inherits native transactions and customizes only public pressure/summarize hooks', () => {
  const f = fixture()
  assert(f.instance instanceof FakeNativeEngine)
  for (const service of [...FakeNativeEngine.inject, 'agents', 'sessionQuery', 'tools']) {
    assert(Plugin.inject.includes(service), 'missing native service dependency: ' + service)
  }
  assert.deepEqual(Object.getOwnPropertyNames(Plugin.prototype).sort(), ['compactIfNeeded', 'constructor', 'summarize'])
  assert.equal(f.instance.selectRegion(), 'native-region-selection')
  assert.equal(f.instance.persistCheckpoint(), 'native-persistence')
  assert.equal(f.instance.config, f.config)
})

test('custom Chat summaries inherit only a supported effort on the same route from alpha.3', async () => {
  for (const [version, sameRoute, supported, expected] of [
    ['0.4.0-alpha.2', true, true, undefined],
    ['0.4.0-alpha.3', true, true, 'off'],
    ['0.4.0-rc.1', true, false, undefined],
    ['0.4.0-rc.1', false, true, undefined],
  ]) {
    const f = fixture({ latest: { provider:'p', model:'m', reasoningEffort:'off' }, config: sameRoute ? {} :
      { summarizationProvider:'p', summarizationModel:'other' } })
    const Compaction = createChatCompactionPlugin({BasicCompactionEngine:FakeNativeEngine},
      {BlockAssembler:FakeBlockAssembler}, CONTINUATION_COMPACTION_INSTRUCTION, version)
    let reads = 0
    f.instance.ctx.llm.resolveModelInfo = async () => {
      reads++
      return {reasoning:{efforts:supported ? [{id:'off'}] : [{id:'high'}]}}
    }
    await new Compaction(f.instance.ctx, f.config).summarize({ messages:[] }, f.agent)
    assert.equal(f.calls[0].reasoningEffort, expected)
    assert.equal(Object.hasOwn(f.calls[0], 'reasoningEffort'), expected !== undefined)
    assert.equal(reads, version !== '0.4.0-alpha.2' && sameRoute ? 1 : 0)
  }
})

test('imported history keeps old pressure timing and follows full-window admission from alpha.2', async () => {
  class Native extends FakeNativeEngine { async compactRegion() {} }
  for (const [version, usage, shouldSummarize] of [
    ['0.4.0-alpha.1', 46000, true],
    ['0.4.0-alpha.2', 46000, false],
    ['0.4.0-rc.1', 88000, true],
  ]) {
    const f = fixture({ events:[{type:'harness-remote/history-import/source'}], config:{
      auto:true, thresholdRatio:0.9, headroomTokens:10000,
      summarizationProvider:'summary', summarizationModel:'summary-model',
    } })
    const handlers = new Map(), ctx = f.instance.ctx
    ctx.on = (name, handler) => handlers.set(name, handler)
    ctx.tokenMeter = { measure:() => ({nodes:[], totalTokens:usage}) }
    const summaryAdmission = Error('summary model selected')
    ctx.llm.resolveModelInfo = async provider => {
      if (provider === 'summary') throw summaryAdmission
      return {context:{contextWindow:100000}}
    }
    const Compaction = createChatCompactionPlugin({BasicCompactionEngine:Native}, {}, CONTINUATION_COMPACTION_INSTRUCTION, version)
    new Compaction(ctx, f.config)
    const route = { provider:'p', model:'m', maxTokens:60000 }
    const result = handlers.get('agent/request')({agent:f.agent,signal:new AbortController().signal, turn:1, step:1}, async () => route)
    if (shouldSummarize) await assert.rejects(result, e => e === summaryAdmission)
    else assert.equal(await result, route)
  }
})

test('summary preserves the entire frozen input prefix, system/developer messages, tools and history in exact order', async () => {
  const input = freeze({ messages: [
    { role: 'system', content: [text('合成系统要求')] },
    { role: 'user', content: [text('第一轮问题')] },
    { role: 'assistant', content: [{ type: 'reasoning', text: '历史思考', signature: 'historical-signature' },
      { type: 'tool-call', callId: 'search-1', name: 'search', arguments: { query: '合成问题' } }] },
    { role: 'tool', callId: 'search-1', content: [text('历史结果')] },
    { role: 'developer', content: [text('中途系统更新保持原位')] },
    { role: 'assistant', content: [text('历史回答')] },
    { role: 'user', content: [text('后来纠正，继续讨论')] },
  ], tools: [{ name: 'search', description: 'synthetic search', parameters: { type: 'object', properties: {} } }] })
  const before = structuredClone(input), f = fixture(), signal = new AbortController().signal
  await f.instance.summarize(input, f.agent, signal)
  assert.equal(f.calls.length, 1)
  const request = f.calls[0]
  assert.deepEqual(input, before)
  assert.equal(request.messages.length, input.messages.length + 1)
  input.messages.forEach((message, index) => assert.equal(request.messages[index], message))
  assert.notEqual(request.messages, input.messages)
  assert.deepEqual(request.messages.at(-1), { role: 'user', content: [text(CONTINUATION_COMPACTION_INSTRUCTION)] })
  assert(Object.isFrozen(request.messages.at(-1)))
  assert(Object.isFrozen(request.messages.at(-1).content))
  assert(Object.isFrozen(request.messages.at(-1).content[0]))
  assert.notEqual(request.tools, input.tools)
  assert.equal(request.tools[0], input.tools[0])
  assert.equal(request.toolHistory, f.toolHistory)
  assert.equal(request.signal, signal)
  assert.equal(request.sessionId, f.agent.session.id)
  assert.equal(request.purpose, 'compaction')
})

test('summary instructions preserve corrections and gaps without assuming a coding or roleplay workflow', () => {
  assert.match(CONTINUATION_COMPACTION_INSTRUCTION, /not necessarily a coding task or a roleplay/)
  assert.match(CONTINUATION_COMPACTION_INSTRUCTION, /Do not invent those categories when absent/)
  assert.match(CONTINUATION_COMPACTION_INSTRUCTION, /Later corrections supersede earlier values/)
  assert.match(CONTINUATION_COMPACTION_INSTRUCTION, /do not invent their contents/)
  assert.match(CONTINUATION_COMPACTION_INSTRUCTION, /not a new system prompt/)
  assert.match(CONTINUATION_COMPACTION_INSTRUCTION, /Do not expose intermediate reasoning as established facts/)
})

test('latest complete session route wins over old agent options and is read anew for each call', async () => {
  const latest = { provider: 'new-provider', model: 'new-model' }, f = fixture({ latest })
  const first = await f.instance.summarize({ messages: [] }, f.agent)
  assert.equal(first.provider, 'new-provider'); assert.equal(first.model, 'new-model')
  latest.provider = 'newer-provider'; latest.model = 'newer-model'
  const second = await f.instance.summarize({ messages: [] }, f.agent)
  assert.equal(second.provider, 'newer-provider'); assert.equal(second.model, 'newer-model')
  assert.deepEqual(f.agent.options, { provider: 'old-provider', model: 'old-model' })
})

test('a rejected model switch summarizes with the last model that answered, with its exact policy', async () => {
  const events = [{ type: 'assistant/message', data: { message: { source: { kind: 'model', provider: 'answered', model: 'large' } } } },
    { type: 'request/header', data: { config: { provider: 'new-provider', model: 'new-model' } } }]
  const f = fixture({ events, config: { modelPolicies: [{ provider: 'answered', model: 'large', maxTokens: 777 }] } })
  const result = await f.instance.summarize({ messages: [] }, f.agent)
  assert.equal(result.provider, 'answered'); assert.equal(result.model, 'large'); assert.equal(result.maxTokens, 777)
  assert.deepEqual(f.agent.session.requestHeader().config, { provider: 'new-provider', model: 'new-model' })
})

test('historical web export model labels never become a live compaction destination', async () => {
  for (const provider of ['deepseek-web-history', 'deepseek-chat-export']) {
    const events = [{ type: 'assistant/message', data: { message: { source: { kind: 'model', provider, model: 'export-only' } } } }]
    const f = fixture({ events })
    assert.equal((await f.instance.summarize({ messages: [] }, f.agent)).provider, 'new-provider')
    events.push({ type: 'assistant/message', data: { message: { source: { kind: 'model', provider: 'answered', model: 'large' } } } })
    assert.equal((await f.instance.summarize({ messages: [] }, f.agent)).provider, 'answered')
  }
})

test('summary preserves ordered incremental system updates and retirement notices', async () => {
  const messages = [ { role: 'system', content: [text('initial sections')] }, { role: 'user', content: [text('one')] },
    { role: 'system', content: [text('updated section'), text('retired section notice')] },
    { role: 'assistant', content: [text('two')] } ]
  const f = fixture(); await f.instance.summarize({ messages }, f.agent)
  assert.deepEqual(f.calls[0].messages.slice(0, messages.length), messages)
})

test('a stale session observation cannot choose a route or submit a summary', async () => {
  const f = fixture(); let disposed = false
  f.instance.ctx.sessionQuery.observeSession = async () => {
    f.instance.ctx.agents.get = () => undefined
    return { source: 'live', header: f.agent.session.header, events: [], [Symbol.dispose]() { disposed = true } }
  }
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent), { code: 'CHAT_HISTORY_SCOPE' })
  assert.equal(disposed, true); assert.equal(f.calls.length, 0)
})

test('a different resource revision supplies its exact literal summary instruction', async () => {
  const changed = 'Revised summary rules {{model}} — do not interpret this template.'
  const Updated = createChatCompactionPlugin({ BasicCompactionEngine: FakeNativeEngine }, {
    BlockAssembler: FakeBlockAssembler, LlmError: FakeLlmError,
  }, changed)
  const f = fixture(), engine = new Updated(f.instance.ctx, f.config)
  await engine.summarize({ messages: [] }, f.agent)
  assert.equal(f.calls[0].messages.at(-1).content[0].text, changed)
  assert.notEqual(f.calls[0].messages.at(-1).content[0].text, CONTINUATION_COMPACTION_INSTRUCTION)
})

test('missing or partial latest route falls back to the agent route, never mixes providers/models', async () => {
  for (const latest of [null, {}, { provider: 'partial-provider' }, { model: 'partial-model' }]) {
    const f = fixture({ latest }), result = await f.instance.summarize({ messages: [] }, f.agent)
    assert.equal(result.provider, 'old-provider'); assert.equal(result.model, 'old-model')
  }
  const f = fixture(); f.agent.session.requestHeader = () => undefined
  assert.equal((await f.instance.summarize({ messages: [] }, f.agent)).provider, 'old-provider')
})

test('explicit global summary provider/model wins while the route remains unchanged', async () => {
  const f = fixture({ config: { summarizationProvider: 'summary-provider', summarizationModel: 'summary-model', maxTokens: 4096 } })
  const result = await f.instance.summarize({ messages: [] }, f.agent)
  assert.equal(result.provider, 'summary-provider'); assert.equal(result.model, 'summary-model')
  assert.equal(result.maxTokens, 4096)
  assert.equal(f.calls[0].maxTokens, 4096)
  assert.deepEqual(f.agent.session.requestHeader().config, { provider: 'new-provider', model: 'new-model' })
})

test('model policy matches both latest provider and model, not stale options or model alone', async () => {
  const f = fixture({ config: { summarizationProvider: 'global-p', summarizationModel: 'global-m', modelPolicies: [
    { provider: 'old-provider', model: 'old-model', summarizationProvider: 'stale-p', summarizationModel: 'stale-m', maxTokens: 111 },
    { provider: 'foreign-provider', model: 'new-model', summarizationProvider: 'wrong-p', summarizationModel: 'wrong-m', maxTokens: 222 },
    { provider: 'new-provider', model: 'new-model', summarizationProvider: 'policy-p', summarizationModel: 'policy-m', maxTokens: 333 },
  ] } })
  const result = await f.instance.summarize({ messages: [] }, f.agent)
  assert.equal(result.provider, 'policy-p'); assert.equal(result.model, 'policy-m'); assert.equal(result.maxTokens, 333)
})

test('policy can override only token budget, while unmatched policy leaves native defaults', async () => {
  for (const [provider, expected] of [['new-provider', 777], ['other-provider', 2048]]) {
    const f = fixture({ config: { modelPolicies: [{ provider, model: 'new-model', maxTokens: 777 }] } })
    const result = await f.instance.summarize({ messages: [] }, f.agent)
    assert.equal(result.provider, 'new-provider'); assert.equal(result.model, 'new-model'); assert.equal(result.maxTokens, expected)
  }
})

test('explicit empty policy summary target falls back to routed conversation, not global summary target', async () => {
  const f = fixture({ config: { summarizationProvider: 'global-p', summarizationModel: 'global-m', modelPolicies: [
    { provider: 'new-provider', model: 'new-model', summarizationProvider: '', summarizationModel: '' },
  ] } })
  const result = await f.instance.summarize({ messages: [] }, f.agent)
  assert.equal(result.provider, 'new-provider'); assert.equal(result.model, 'new-model')
})

test('missing route fails before any model call', async () => {
  const f = fixture({ latest: null, options: {} })
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent), /No provider\/model/)
  assert.equal(f.calls.length, 0)
})

test('absent tools, signal and usage remain absent; an explicitly empty tools list remains present', async () => {
  const f = fixture(), result = await f.instance.summarize({ messages: [] }, f.agent)
  assert.equal('tools' in f.calls[0], false); assert.equal('signal' in f.calls[0], false); assert.equal('usage' in result, false)
  await f.instance.summarize(freeze({ messages: [], tools: [] }), f.agent)
  assert.deepEqual(f.calls[1].tools, [])
})

test('assembled text becomes summary while raw reasoning, block order and usage are preserved', async () => {
  const thinking = freeze({ type: 'reasoning', text: '不能当成事实写入的合成思考', signature: 'provider-signature' })
  const first = freeze(text('事实与约束。')), second = freeze(text('未完事项。'))
  const usage = freeze({ inputTokens: 111, outputTokens: 22, reasoningTokens: 5, cachedInputTokens: 90 })
  const chunks = freeze([{ blocks: [thinking] }, { blocks: [first] }, { blocks: [second], usage, finish: { kind: 'stop' } }])
  const f = fixture({ chunks }), result = await f.instance.summarize({ messages: [] }, f.agent)
  assert.deepEqual(result.rawOutput, [thinking, first, second])
  assert.equal(result.rawOutput[0], thinking)
  assert.deepEqual(result.summary, [first, second])
  assert.equal(result.summary[0], first); assert.equal(result.summary[1], second)
  assert.equal(result.usage, usage)
  assert.equal(result.llmStreamCall, true)
  assert.equal(result.maxTokens, f.config.maxTokens)
})

test('already-aborted signal rejects without requesting a model', async () => {
  const controller = new AbortController(), reason = new Error('synthetic cancellation')
  controller.abort(reason)
  const f = fixture()
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent, controller.signal), error => error === reason)
  assert.equal(f.calls.length, 0)
})

test('abort during stream rejects even if an adapter still yields complete text', async () => {
  const controller = new AbortController(), reason = new Error('synthetic midstream cancellation')
  const f = fixture({ afterChunk: () => controller.abort(reason) })
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent, controller.signal), error => error === reason)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].signal, controller.signal)
})

for (const kind of ['error', 'aborted']) test(`${kind} finish rejects partial text and preserves structured failure`, async () => {
  const failure = freeze({ message: 'synthetic provider failure', code: kind === 'error' ? 'RATE_LIMIT' : 'ABORTED', retryAfterMs: 123 })
  const f = fixture({ chunks: [{ blocks: [text('partial output')], finish: { kind, failure } }] })
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent), error => {
    assert(error instanceof FakeLlmError); assert.equal(error.message, failure.message)
    assert.equal(error.code, failure.code); assert.equal(error.failure, failure); return true
  })
})

test('stream exception is propagated unchanged; no retry or synthetic checkpoint is manufactured', async () => {
  const error = new Error('synthetic stream failure'), f = fixture({ streamError: error })
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent), actual => actual === error)
  assert.equal(f.calls.length, 1)
})

test('max-tokens finish rejects nonempty but truncated output', async () => {
  const f = fixture({ chunks: [{ blocks: [text('unfinished checkpoint')], finish: { kind: 'max-tokens' } }] })
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent), error => error.code === 'MAX_TOKENS')
})

for (const [name, blocks] of [
  ['empty', []], ['whitespace', [text(' \n\t')]], ['reasoning-only', [{ type: 'reasoning', text: 'not a checkpoint' }]],
]) test(`${name} assembled output is rejected instead of erasing the conversation`, async () => {
  const f = fixture({ chunks: [{ blocks }] })
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent), /contained no text/)
})

for (const block of [
  { type: 'tool-call', callId: 'new-action', name: 'search', arguments: {} },
  { type: 'tool-result', callId: 'invented-action', content: [text('invented result')] },
  { type: 'image', url: 'https://example.invalid/image.png' },
  { type: 'audio', data: 'synthetic' },
]) test(`non-text ${block.type} output is rejected even alongside valid text`, async () => {
  const f = fixture({ chunks: [{ blocks: [text('valid text is not enough'), block] }] })
  await assert.rejects(f.instance.summarize({ messages: [] }, f.agent), error => {
    assert(error instanceof FakeLlmError); assert.equal(error.code, 'UNSUPPORTED_CONTENT'); return true
  })
  assert.equal(f.calls.length, 1)
})
