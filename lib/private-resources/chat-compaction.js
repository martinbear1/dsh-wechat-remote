/** Native summarize hook plus imported-only admission through public hooks.
 * The installed DSH still owns every compaction transaction and checkpoint. */
import { resourceError, resourcePromptValid } from './contract.js';
import { installImportedContinuation } from '../history-import/continuation.js';
import { importedSession } from '../history-import/chat-session.js';
import { conversationSummaryRoute } from '../history-import/summary-route.js';
import { compareVersions } from '../update-policy.js';
/** Separate authored data from native configuration. Native defaults and
 * exact-route model policies still go through the installed engine's strict
 * validator; no unknown resource field is silently accepted by this wrapper. */
export function chatCompactionConfig(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['instruction', 'native'].includes(key))
        || !Object.hasOwn(value, 'instruction') || !resourcePromptValid(value.instruction)
        || (value.native !== undefined && (!value.native || typeof value.native !== 'object' || Array.isArray(value.native))))
        throw resourceError('resource-prompt-invalid', 'Chat 摘要配置无效。');
    return { instruction: value.instruction, native: { ...(value.native ?? {}) } };
}
/** Modules are supplied by the host, not bundled private copies. The factory
 * also allows contract tests without a live model or real session. */
export function createChatCompactionPlugin(native, llm, instruction, engineVersion) {
    if (!resourcePromptValid(instruction))
        throw resourceError('resource-prompt-invalid', 'Chat 摘要正文无效。');
    const windowPressure = !!engineVersion && compareVersions(engineVersion, '0.4.0-alpha.2') >= 0;
    const inheritEffort = !!engineVersion && compareVersions(engineVersion, '0.4.0-alpha.3') >= 0;
    return class ChatCompaction extends native.BasicCompactionEngine {
        static inject = [...new Set([...(native.BasicCompactionEngine.inject ?? []), 'agents', 'sessionQuery', 'tools'])];
        imported;
        constructor(ctx, config = {}) {
            super(ctx, config);
            this.imported = installImportedContinuation(ctx, this, instruction, windowPressure);
        }
        // The native engine deliberately dispatches this public method virtually.
        // Defer imported pressure to the resolved request route, leaving ordinary
        // Chat and the host's transaction/manual-compaction implementation intact.
        async compactIfNeeded(agent, trigger, signal) {
            if (this.config.auto && trigger === 'pressure' && await importedSession(this.ctx, agent, signal))
                return null;
            return super.compactIfNeeded(agent, trigger, signal);
        }
        async summarize(input, agent, signal) {
            signal?.throwIfAborted();
            const bounded = this.imported.get(agent);
            const routed = bounded?.target ?? await conversationSummaryRoute(this.ctx, agent, signal);
            const override = this.config.modelPolicies.find((policy) => policy.provider === routed?.provider && policy.model === routed?.model);
            // Match native exact-route summary policy; the inherited engine already
            // resolved and validated all defaults and model-specific overrides.
            const provider = override?.summarizationProvider ?? this.config.summarizationProvider;
            const model = override?.summarizationModel ?? this.config.summarizationModel;
            const maxTokens = bounded?.maxTokens ?? override?.maxTokens ?? this.config.maxTokens;
            const target = bounded?.target ?? (provider ? { provider, model } : routed);
            if (!target?.provider || !target?.model)
                throw new Error('No provider/model available for conversation compaction');
            const last = inheritEffort ? agent.session.requestHeader()?.config : undefined;
            let reasoningEffort;
            if (typeof last?.reasoningEffort === 'string' && last.provider === target.provider && last.model === target.model) {
                const info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
                if (info.reasoning?.efforts.some((effort) => effort.id === last.reasoningEffort))
                    reasoningEffort = last.reasoningEffort;
                signal?.throwIfAborted();
            }
            const checkpointRequest = Object.freeze({ role: 'user', content: Object.freeze([
                    Object.freeze({ type: 'text', text: bounded?.instruction ?? instruction }),
                ]) });
            const options = {
                provider: target.provider, model: target.model,
                messages: [...input.messages, checkpointRequest],
                toolHistory: agent.session.toolHistory(),
                ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
                maxTokens, sessionId: agent.session.id, purpose: 'compaction',
                ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
                ...(signal === undefined ? {} : { signal }),
            };
            const assembler = new llm.BlockAssembler();
            for await (const chunk of this.ctx.llm.stream(options))
                assembler.push(chunk);
            signal?.throwIfAborted();
            const finish = assembler.finish;
            if (finish.kind === 'error' || finish.kind === 'aborted')
                throw new llm.LlmError(finish.failure.message, finish.failure.code, finish.failure);
            if (finish.kind === 'max-tokens')
                throw Object.assign(new Error('Conversation checkpoint was truncated'), { code: 'MAX_TOKENS' });
            const rawOutput = assembler.blocks();
            // A summary call must never manufacture a tool result or execute a tool.
            if (rawOutput.some(block => !['text', 'reasoning'].includes(block.type)))
                throw new llm.LlmError('Conversation checkpoint must contain text only', 'UNSUPPORTED_CONTENT');
            const summary = rawOutput.filter(block => block.type === 'text');
            if (!summary.some(block => block.text.trim()))
                throw new Error('Conversation checkpoint contained no text');
            return { summary, rawOutput, llmStreamCall: true,
                provider: options.provider, model: options.model, maxTokens,
                ...(assembler.usage === undefined ? {} : { usage: assembler.usage }) };
        }
    };
}
export default async function chatCompaction(ctx, config) {
    const { instruction, native: nativeConfig } = chatCompactionConfig(config);
    const moduleName = (name) => `@deepseek-ai/dsh-${name}`;
    // Source compositions and installed desktops can load different engine versions.
    const [native, llm, manifest] = await Promise.all([import(moduleName('compaction-basic')), import(moduleName('llm')),
        import(moduleName('compaction-basic/package.json'), { with: { type: 'json' } })]);
    ctx.plugin(createChatCompactionPlugin(native, llm, instruction, manifest.default.version), nativeConfig);
}
