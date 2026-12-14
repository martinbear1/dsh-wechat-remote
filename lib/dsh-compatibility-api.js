import { invokeLegacyRpc, invokeLegacyPermissionRpc, parseLegacyClientRequest, resolveTypertGateway } from './dsh-protocol-compat.js';
import { DshRealtimeCompatibility } from './dsh-realtime-compat.js';
import { objectRpcBudget } from './object-transfer-budget.js';
import { hasTimeline, timelineReports } from './dsh-timeline-reports.js';
import { NodeVoice, nodeVoiceMethods, voiceError } from './node-voice.js';
function response(statusCode, value) {
    return {
        statusCode,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        body: Buffer.from(JSON.stringify(value)),
    };
}
/** One in-process protocol boundary shared by both authenticated transports. */
export class DshCompatibilityApi {
    ctx;
    dshPort;
    owner;
    /** Optional observer owned by the authenticated gate; no native host API replacement. */
    taskNotificationRequest;
    /** Owned by the gate; credentials are removed before any native dispatch. */
    privateInput;
    realtime;
    connections = new Set();
    disposed = false;
    voice;
    constructor(ctx, dshPort, owner) {
        this.ctx = ctx;
        this.dshPort = dshPort;
        this.owner = owner;
        this.realtime = new DshRealtimeCompatibility(ctx);
    }
    createConnection() {
        if (this.disposed)
            throw new Error('DSH compatibility adapter is stopping');
        const connection = new DshCompatibilityApi(this.ctx, this.dshPort, this);
        this.connections.add(connection);
        return connection;
    }
    get configuration() { return this.owner?.configuration ?? this; }
    handlesPath(path) {
        if (this.configuration.privateInput && path === '/api/wechatPrivateUpdates')
            return true;
        if (this.configuration.taskNotificationRequest && path === '/api/wechatTaskNotifications')
            return true;
        if (resolveTypertGateway(this.ctx))
            return true;
        const invoker = this.ctx.get('typertGateway');
        return typeof invoker?.invoke === 'function' && Boolean(this.dshPort)
            && path.split('?')[0] === '/api/session.prompt';
    }
    async flushPermission(sessionId) {
        const sessions = this.ctx.get('sessions');
        const session = sessions?.get?.(sessionId);
        if (!session || typeof sessions?.flush !== 'function') {
            throw Object.assign(new Error('无法确认权限已保存；请检查主机会话存储服务'), { code: 'adapter/permission-persistence-unavailable' });
        }
        if (!await sessions.flush(session)) {
            throw Object.assign(new Error('权限缺少持久化存储确认；请检查主机存储配置'), { code: 'adapter/permission-persistence-unavailable' });
        }
    }
    async nativeRequest(method, body, signal) {
        if (!this.dshPort || !['session.prompt', 'session.history'].includes(method))
            throw new Error('Unsupported native compatibility endpoint');
        const res = await fetch(`http://127.0.0.1:${this.dshPort}/api/${method}`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: Buffer.from(body), signal, redirect: 'error',
        });
        return { statusCode: res.status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, body: new Uint8Array(await res.arrayBuffer()) };
    }
    async request(request) {
        if (this.disposed)
            throw new Error('DSH compatibility connection is closed');
        return this.dispatch(request);
    }
    async dispatch(request) {
        const gateway = resolveTypertGateway(this.ctx);
        const invoker = this.ctx.get('typertGateway');
        if (!gateway && !this.handlesPath(request.path))
            return response(503, { error: 'DSH compatibility gateway is unavailable' });
        if (request.method !== 'POST')
            return response(405, { error: 'DSH RPC requires POST' });
        if (request.body.byteLength > 32 * 1024 * 1024)
            return response(413, { error: 'DSH request is too large' });
        try {
            request.signal.throwIfAborted();
            const url = new URL(request.path, 'http://dsh.local');
            if (url.origin !== 'http://dsh.local' || !url.pathname.startsWith('/api/')) {
                return response(404, { error: 'Unknown DSH API path' });
            }
            const body = JSON.parse(Buffer.from(request.body).toString('utf8'));
            const { privateInput, taskNotificationRequest } = this.configuration;
            if (url.pathname === '/api/wechatPrivateUpdates' && privateInput) {
                return response(200, { type: 'server-response', rpcId: body.rpcId,
                    result: { ok: true, value: await privateInput.describe(body.payload, request.signal) } });
            }
            if (url.pathname === '/api/wechatTaskNotifications' && taskNotificationRequest) {
                return response(200, { type: 'server-response', rpcId: body.rpcId,
                    result: { ok: true, value: await taskNotificationRequest(body.payload) } });
            }
            if (url.pathname === '/api/respond') {
                return response(200, await this.realtime.respond(body));
            }
            const legacy = parseLegacyClientRequest(decodeURIComponent(url.pathname.slice(5)), body);
            if (legacy.method === 'wechatTimelineReports') {
                if (!gateway || !this.owner || !hasTimeline(this.ctx))
                    return response(403, { error: '此节点未提供时间线报告' });
                try {
                    const value = await timelineReports(gateway, legacy.payload, AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]));
                    return response(200, { type: 'server-response', rpcId: legacy.rpcId, result: { ok: true, value } });
                }
                catch {
                    return response(200, { type: 'server-response', rpcId: legacy.rpcId, result: { ok: false, error: {
                                code: 'timeline/unavailable', message: '暂时无法读取这份会话报告，请返回列表刷新。'
                            } } });
                }
            }
            if (legacy.method === 'wechatVoice') {
                if (!gateway || !this.owner)
                    return response(403, { error: '请通过已配对的电脑节点使用语音' });
                this.voice ??= new NodeVoice(gateway, () => nodeVoiceMethods(this.ctx));
                try {
                    const value = await this.voice.call(legacy.payload, AbortSignal.any([request.signal, AbortSignal.timeout(40_000)]));
                    return response(200, { type: 'server-response', rpcId: legacy.rpcId, result: { ok: true, value } });
                }
                catch (error) {
                    return response(200, { type: 'server-response', rpcId: legacy.rpcId, result: { ok: false, error: voiceError(error) } });
                }
            }
            const ownerInput = legacy.payload.ownerInput;
            delete legacy.payload.ownerInput;
            if (legacy.method === 'session.prompt' && Array.isArray(legacy.payload.content)) {
                if (legacy.payload.content.filter(part => part?.type === 'file').length > 6)
                    throw Error('每条消息最多 6 个文件');
                const inputs = this.ctx.get('agentInputs');
                legacy.payload.content = legacy.payload.content.map(part => {
                    if (part?.type !== 'file' || !part.inputToken)
                        return part;
                    if (!inputs)
                        throw Error('此节点尚不支持文件附件');
                    return inputs.resolve(String(legacy.payload.sessionId), part.inputToken);
                });
            }
            if (!gateway) {
                const signal = AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]);
                const reply = await invokeLegacyPermissionRpc(invoker, legacy, signal, async (sessionId) => {
                    const native = await this.nativeRequest('session.history', Buffer.from(JSON.stringify({
                        type: 'client-request', rpcId: legacy.rpcId + '-readback', method: 'session.history', payload: { sessionId, maxMessages: 1 },
                    })), signal);
                    const result = JSON.parse(Buffer.from(native.body).toString()).result;
                    if (native.statusCode !== 200 || !result?.ok)
                        throw new Error('DSH 权限状态回读失败；请刷新会话核对');
                    return result.value;
                }, sessionId => this.flushPermission(sessionId));
                // Non-command prompts keep the old Host's own semantics. Never forward
                // an invalid/failed permission command as ordinary model text.
                return reply ? response(200, reply) : this.nativeRequest('session.prompt', Buffer.from(JSON.stringify(legacy)), signal);
            }
            // 配合临时占用误报规避：先记录手机操作，再订阅/派发，finally 中释放。
            // 这只供通知分类使用；真实 RPC 返回值和失败不改写，也不接管原生会话。
            const releaseRequest = this.realtime.trackSessionRequest(legacy);
            let reply;
            try {
                this.realtime.subscribeSession(legacy.payload.sessionId);
                const invoke = () => invokeLegacyRpc(gateway, legacy, {
                    signal: AbortSignal.any([request.signal, AbortSignal.timeout(objectRpcBudget(legacy.method, legacy.payload) ?? 90_000)]),
                    describeHost: () => ({ cwd: process.cwd() }),
                    flushPermission: sessionId => this.flushPermission(sessionId),
                });
                reply = legacy.method === 'session.prompt' && privateInput
                    ? await privateInput.run(legacy.payload, ownerInput, invoke, legacy.rpcId) : await invoke();
            }
            finally {
                releaseRequest();
            }
            if (legacy.method === 'session.create' && reply.result.ok) {
                const value = reply.result.value;
                this.realtime.subscribeSession(value?.sessionId);
            }
            return response(200, reply);
        }
        catch (error) {
            request.signal.throwIfAborted();
            return response(400, { error: error instanceof Error ? error.message : 'Invalid DSH request' });
        }
    }
    connectEvents(path, peer) {
        if (path.startsWith('/api/wechatVoiceStream?')) {
            if (this.disposed || !this.owner || !this.voice)
                throw new Error('朗读连接已结束');
            const params = new URLSearchParams(path.slice(path.indexOf('?') + 1));
            const segment = params.get('segment'), played = params.get('played');
            if (!segment || !played || !/^\d{1,4}$/.test(segment) || !/^\d{1,9}$/.test(played))
                throw new Error('朗读进度无效');
            return this.voice.openSegment(params.get('id') ?? '', Number(segment), Number(played), peer);
        }
        if (path !== '/api/events.mux' && path !== '/api/events.host') {
            throw new Error('Unsupported DSH event stream');
        }
        if (!resolveTypertGateway(this.ctx))
            throw new Error('DSH compatibility gateway is unavailable');
        return this.realtime.connect(path, peer);
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        this.voice?.dispose();
        for (const connection of this.connections)
            connection.dispose();
        this.connections.clear();
        this.owner?.connections.delete(this);
        this.realtime.dispose();
    }
}
