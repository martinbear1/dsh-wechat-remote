/** Host-only contract differences. No network probing or per-request retries. */
import { hostRuntimeVersion } from './dsh-host-context.js';
import { withNativePeer, withNativePeerStream } from './dsh-native-peer.js';
import { resolveDshSessionAddress } from './dsh-session-address.js';
import { archiveMobileSession, interruptMobileChild, promptMobileChild, selectMobileChildModel, supportsSideFork } from './dsh-mobile-session-actions.js';
import { resolveSubagentCatalogProjection } from './dsh-subagent-projection.js';
const movedSessionMethods = new Map([
    ['page', ['session', 'events']],
    ['modelCatalog', ['models', 'catalog']],
    ['openWorkspacePath', ['desktopFiles', 'open']],
]);
const contracts = new WeakMap();
/** Inspect only the RUNNING CLI, never another global/npm cache install. */
export function runningDshVersion(entry = process.argv[1], ctx) {
    return hostRuntimeVersion(ctx, entry);
}
/** No carrier-arity capability exists. Follow the official 0.1.7-alpha.1
 * boundary centrally, not Function.length or trial calls. Retire the legacy
 * branch once pre-0.1.7 hosts leave the support matrix. */
export function usesDuplexEvents(version) {
    if (!version)
        return false; // Pre-packaged/source hosts use the legacy carrier.
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version);
    if (!match)
        throw new Error('无法识别当前 DSH 事件协议版本');
    const [, major, minor, patch] = match.map(Number);
    return major > 0 || minor > 1 || minor === 1 && patch >= 7;
}
export function openHostEvents(gateway, endpoint, payload, signal, ctx, peer) {
    let contract = contracts.get(gateway);
    if (!contract) {
        contract = { duplex: usesDuplexEvents(hostRuntimeVersion(ctx)) };
        contracts.set(gateway, contract);
    }
    signal.throwIfAborted();
    // Same in-process operator identity as before. No new network authority,
    // buffered uplink, background task or duplicate subscription.
    const empty = { async *[Symbol.asyncIterator]() { } };
    return withNativePeerStream(ctx, signal, lease => contract.duplex
        ? gateway.wireStream.open(endpoint, payload, empty, lease.peer, lease.signal)
        : gateway.wireStream.open(endpoint, payload, lease.signal), peer);
}
export function workspaceReadArguments(ctx, args) {
    const registry = ctx.get('typert');
    const descriptor = registry?.local?.get('workspaceFiles/readBytes');
    const names = descriptor?.parameters?.map((parameter) => parameter.wire);
    if (names?.includes('options') && !names.includes('range')) {
        const { range, ...rest } = args;
        return { ...rest, options: { range } };
    }
    if (names?.includes('range') && !names.includes('options'))
        return args;
    if (descriptor || registry?.local?.hasSeen?.('workspaceFiles/readBytes'))
        throw new Error('DSH 文件接口暂不可用，请稍后重试');
    // Old SRC mode has no strict descriptors; use the running host contract.
    if (usesDuplexEvents(hostRuntimeVersion(ctx))) {
        const { range, ...rest } = args;
        return { ...rest, options: { range } };
    }
    return args;
}
export function nativeFileBytes(value) {
    if (value instanceof Uint8Array)
        return Buffer.from(value);
    if (typeof value === 'string')
        return Buffer.from(value, 'base64');
    throw new Error('DSH 返回了无效的文件字节');
}
/** DSH 0.1.7 moved the browser child catalog to parent projections. Keep the
 * shipped phone vocabulary here, without resurrecting a removed Remote method
 * or inspecting native log files. Mutations still use native admission checks.
 * Remove this projection when the phone contract adopts parent projections. */
export function projectedSubagentCatalog(parent, projection, rows) {
    const entries = projection?.values?.subagentCatalog;
    if (!Array.isArray(entries) || !Array.isArray(rows))
        throw new Error('DSH 子代理目录暂不可读取');
    const byId = new Map(rows.map(row => [row.sessionId, row]));
    const parents = new Set(rows.filter(row => row.origin === 'subagent').map(row => row.parentSessionId));
    const ids = new Set();
    return { parentAvailable: byId.get(parent)?.agentAvailable === true, entries: entries.map((entry) => {
            if (typeof entry.id !== 'string' || !entry.id || ids.has(entry.id))
                throw new Error('DSH 子代理目录不完整');
            ids.add(entry.id);
            if (entry.mode !== 'one-shot' && entry.mode !== 'continuable')
                return { id: entry.id, kind: 'diagnostic', reason: 'unsupported' };
            const row = byId.get(entry.id);
            if (row && (row.origin !== 'subagent' || row.parentSessionId !== parent))
                throw new Error('DSH 子代理归属不一致');
            return { id: entry.id, kind: 'child', mode: entry.mode,
                ...(typeof entry.label === 'string' ? { label: entry.label } : {}),
                activity: row?.running === true ? 'running' : 'inactive', hasChildren: parents.has(entry.id) };
        }) };
}
/** Pure codec inspection, never a trial session creation. Both request and
 * acknowledgement must retain the selected mode; old schemas may strip it. */
export function nativeSessionPresetSelection(ctx) {
    try {
        const descriptor = ctx.get?.('typert')?.local?.get('session/create');
        const parameter = descriptor?.parameters?.find((item) => item.wire === 'request');
        const schema = (codec) => typeof codec?.create === 'function' ? codec.create() : codec?.schema;
        const sample = { sessionId: 'session-00000000-0000-4000-8000-000000000001', agentPreset: 'harness-contract-check' };
        const input = schema(parameter?.codec)?.safeParse(sample);
        const output = schema(descriptor?.result)?.safeParse(sample);
        return input?.success === true && input.data?.agentPreset === sample.agentPreset
            && output?.success === true && output.data?.agentPreset === sample.agentPreset;
    }
    catch {
        return false;
    }
}
/** Check a cold Session's recorded mode without acquiring a writer or changing
 * its composition. Live Agents retain their native preset revision even after
 * its declaration is removed. Missing optional APIs leave admission to DSH. */
export async function assertColdSessionPresetAvailable(ctx, sessionId, signal) {
    signal?.throwIfAborted();
    const agents = ctx.get('agents');
    const presets = ctx.get('agentPresets');
    const query = ctx.get('sessionQuery');
    if (typeof agents?.get !== 'function' || agents.get(sessionId)
        || typeof presets?.resolve !== 'function' || typeof query?.observeSession !== 'function')
        return;
    const observation = await query.observeSession(sessionId, { signal, projectionMode: 'all' });
    try {
        signal?.throwIfAborted();
        const selected = observation.projections?.values?.agentPreset;
        // The header is only the creation-time preset, not the current selection.
        if (selected !== null && typeof selected !== 'string')
            return;
        try {
            const mode = await presets.resolve(selected ?? undefined);
            signal?.throwIfAborted();
            if (mode.broken === undefined)
                return;
        }
        catch (error) {
            signal?.throwIfAborted();
            const code = error?.code;
            if (code !== 'agent-preset/not-found' && code !== 'agent-preset/invalid')
                throw error;
        }
        // Native activation may have completed while this read was in flight.
        if (agents.get(sessionId))
            return;
        throw Object.assign(new Error('此会话的模式未启用或暂不可用；请在电脑上检查对应模式，或选择其他会话。未发送本次消息。'), {
            code: 'adapter/session-preset-unavailable',
            details: { sessionId, ...(typeof selected === 'string' ? { agentPreset: selected } : {}) },
        });
    }
    finally {
        observation[Symbol.dispose]();
    }
}
export async function invokeHostRemote(ctx, gateway, request) {
    return withNativePeer(ctx, request.signal, lease => invokeAdmittedHostRemote(ctx, gateway, lease.peer ? { ...request, peer: lease.peer, signal: lease.signal } : request), request.peer);
}
async function invokeAdmittedHostRemote(ctx, gateway, request) {
    if (request.namespace === 'session' && request.method === 'search'
        && ctx.get?.('typert')?.local?.get?.('session/searchStream')) {
        // Keep the published phone's one-page contract, including archived sessions.
        // The native Remote stream applies admission to the request and to each hit.
        const stream = await gateway.stream({ ...request, method: 'searchStream',
            args: { request: { query: request.args?.request?.query, archived: 'include' } } });
        const items = [];
        for await (const frame of stream) {
            request.signal?.throwIfAborted();
            if (frame.type === 'done') {
                if (!frame.available)
                    throw new Error('会话搜索索引暂不可用');
                return { items, hasMore: frame.hasMore };
            }
            if (frame.type !== 'matches' || !Array.isArray(frame.items))
                throw new Error('会话搜索结果格式无效');
            for (const { sessionId, title, snippet } of frame.items) {
                items.push({ sessionId, snippet, ...(title ? { displayTitle: title } : {}) });
            }
        }
        throw new Error('会话搜索中断，请重试');
    }
    // Alpha 4 split deployment-level operations out of session. Select the installed
    // destination before the call so a denial or failed desktop open is never retried.
    const target = request.namespace === 'session' ? movedSessionMethods.get(request.method) : undefined;
    if (target && ctx.get?.('typert')?.local?.get?.(target.join('/'))) {
        return gateway.invoke({ ...request, namespace: target[0], method: target[1] });
    }
    const resolveAddress = (sessionId) => resolveDshSessionAddress({
        invoke: read => invokeAdmittedHostRemote(ctx, gateway, { ...read, peer: request.peer }),
    }, sessionId, request.signal ?? new AbortController().signal);
    if (request.namespace === 'subagents' && request.method === 'interruptByParent') {
        return interruptMobileChild(ctx, gateway, request, resolveAddress);
    }
    if (request.namespace === 'subagents' && request.method === 'selectModelByUser') {
        return selectMobileChildModel(ctx, gateway, request, resolveAddress);
    }
    if (request.namespace === 'session' && request.method === 'fork' && request.args?.request?.origin === 'side') {
        const input = request.args.request;
        if (ctx.get?.('typert')?.local?.get?.('sidechat/fork')) {
            if (input.atSeq !== undefined)
                throw new Error('原生侧聊从会话当前位置创建。');
            return gateway.invoke({ ...request, namespace: 'sidechat', method: 'fork', args: { request: { sessionId: input.sessionId } } });
        }
        if (!supportsSideFork(ctx))
            throw new Error('当前节点不支持原生侧聊，请检查电脑端侧聊插件。');
    }
    if (request.namespace === 'workspace' && (request.method === 'archiveSession' || request.method === 'archiveAllSessions')) {
        return archiveMobileSession(ctx, gateway, request);
    }
    if (request.namespace === 'session' && request.method === 'prompt' && typeof request.args?.request?.sessionId === 'string') {
        const childReceipt = await promptMobileChild(ctx, gateway, request, resolveAddress);
        if (childReceipt)
            return childReceipt;
        await assertColdSessionPresetAvailable(ctx, request.args.request.sessionId, request.signal);
        request.signal?.throwIfAborted();
    }
    if (request.namespace === 'agentPresets' && request.method === 'list') {
        // The native roster marks defaults only when that definition still exists.
        // Uninstalling/turning off a selected mode can therefore leave zero marked
        // rows. Preserve the configured identity as read-only metadata; never fix
        // it by changing the host default during a catalog read or plugin startup.
        const registry = ctx.get?.('agentPresets');
        const configured = registry?.defaultId;
        request.signal?.throwIfAborted();
        const value = await gateway.invoke(request);
        request.signal?.throwIfAborted();
        if (!registry)
            return value; // Older hosts retain their native list contract.
        if (registry.defaultId !== configured)
            throw Object.assign(new Error('默认模式已变化，请刷新模式列表'), { code: 'adapter/preset-catalog-changed' });
        if (!Array.isArray(value?.presets))
            throw new Error('DSH 模式列表暂不可读取');
        const id = typeof configured === 'string' ? configured : '';
        const matching = value.presets.filter((item) => item.id === id);
        return { ...value, sessionPresetSelection: nativeSessionPresetSelection(ctx), defaultPreset: { id, state: !id ? 'unspecified'
                    : matching.length === 1 && matching[0].broken === undefined ? 'available' : 'unavailable' } };
    }
    if (request.namespace === 'settings' && request.method === 'update'
        && request.args?.ns === 'agent-presets' && request.args.patch
        && Object.hasOwn(request.args.patch, 'default')) {
        // The shipped phone names the old form. Discover the live native form
        // before ONE mutation: version guesses and write-then-retry are unsafe.
        request.signal?.throwIfAborted();
        const description = await gateway.invoke({ ...request, namespace: 'settings', method: 'describe', args: {} });
        request.signal?.throwIfAborted();
        const rows = description?.namespaces;
        if (!Array.isArray(rows))
            throw new Error('DSH 预设配置暂不可读取，未修改默认预设');
        const old = rows.filter((row) => row.ns === 'agent-presets');
        const modern = rows.filter((row) => row.ns === 'agent-preset-registry');
        if (old.length === 1 && modern.length === 0)
            return gateway.invoke(request);
        if (modern.length !== 1 || old.length !== 0)
            throw new Error('DSH 预设配置入口不唯一或未就绪，未修改默认预设');
        // Map only the known phone operation, never forward arbitrary old fields
        // into a different form or reinterpret an old form's revision number.
        if (Object.keys(request.args.patch).length !== 1 || typeof request.args.patch.default !== 'string') {
            throw new Error('默认预设设置参数无效');
        }
        if (request.args.expectedRevision !== undefined)
            throw new Error('预设配置已迁移，请刷新后重试');
        const row = modern[0];
        if (!Number.isSafeInteger(row.revision))
            throw new Error('DSH 预设配置版本无效');
        return gateway.invoke({ ...request, args: { ns: row.ns,
                patch: { selectedDefault: request.args.patch.default }, expectedRevision: row.revision } });
    }
    if (request.namespace !== 'subagents' || request.method !== 'list')
        return gateway.invoke(request);
    const registry = ctx.get('typert')?.local;
    // A withdrawn descriptor is a host error, not permission to bypass it.
    if (registry?.get('subagents/list') || registry?.hasSeen?.('subagents/list') || !usesDuplexEvents(hostRuntimeVersion(ctx)))
        return gateway.invoke(request);
    const parent = request.args.parentSessionId;
    if (typeof parent !== 'string' || !parent || parent.length > 256)
        throw new Error('父会话标识无效');
    request.signal?.throwIfAborted();
    const [projection, listing] = await Promise.all([
        gateway.invoke({ ...request, namespace: 'session', method: 'projections', args: { request: { sessionId: parent } } }),
        gateway.invoke({ ...request, namespace: 'session', method: 'list', args: { _request: {} } }),
    ]);
    request.signal?.throwIfAborted();
    // The observation fallback is read-only and only follows BOTH admitted native
    // reads. It cannot replace admission or the actual parent/child list check.
    const resolved = await resolveSubagentCatalogProjection(ctx, parent, projection, request.signal);
    return projectedSubagentCatalog(parent, resolved, listing?.items);
}
