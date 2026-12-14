var __runInitializers = (this && this.__runInitializers) || function (thisArg, initializers, value) {
    var useValue = arguments.length > 2;
    for (var i = 0; i < initializers.length; i++) {
        value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
    }
    return useValue ? value : void 0;
};
var __esDecorate = (this && this.__esDecorate) || function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
    function accept(f) { if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected"); return f; }
    var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
    var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
    var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
    var _, done = false;
    for (var i = decorators.length - 1; i >= 0; i--) {
        var context = {};
        for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
        for (var p in contextIn.access) context.access[p] = contextIn.access[p];
        context.addInitializer = function (f) { if (done) throw new TypeError("Cannot add initializers after decoration has completed"); extraInitializers.push(accept(f || null)); };
        var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
        if (kind === "accessor") {
            if (result === void 0) continue;
            if (result === null || typeof result !== "object") throw new TypeError("Object expected");
            if (_ = accept(result.get)) descriptor.get = _;
            if (_ = accept(result.set)) descriptor.set = _;
            if (_ = accept(result.init)) initializers.unshift(_);
        }
        else if (_ = accept(result)) {
            if (kind === "field") initializers.unshift(_);
            else descriptor[key] = _;
        }
    }
    if (target) Object.defineProperty(target, contextIn.name, descriptor);
    done = true;
};
/**
 * 微信小程序专用的只读 Host 元信息。
 *
 * DSH 原生 host.describe 当前没有电脑名称字段，因此不能把客户端需要的
 * 字段伪造进官方契约。这个独立 Typert Remote 只暴露微信端连接诊断所需的
 * 最小信息；它沿用 DSH Remote 网关与微信 gate 的 Bearer 鉴权，不修改
 * DSH/WebUI 的设置、会话或目录能力。
 */
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { hasTimeline } from './dsh-timeline-reports.js';
import { nodeVoiceMethods } from './node-voice.js';
import { mobileSessionCapabilities } from './dsh-mobile-session-actions.js';
import { fileURLToPath } from 'node:url';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { agentDshHome, agentProfileScope, loadAgentDescriptor, startupDirectory } from './agent-metadata.js';
import { PLUGIN_VERSION } from './plugin-version.js';
import { readOtherEndpointInfo } from './other-endpoint-info.js';
import { ACCOUNT_CAPABILITY } from './account-balance.js';
import { DISPLAY_CAPABILITY } from './conversation-display.js';
import { PLUGINS_CAPABILITY } from './plugin-manager/protocol.js';
import { resolveTypertGateway } from './dsh-protocol-compat.js';
function installedPluginVersion() {
    try {
        const manifestPath = fileURLToPath(new URL('../package.json', import.meta.url));
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        return typeof manifest.version === 'string' && manifest.version ? manifest.version : 'unknown';
    }
    catch (error) {
        return 'unknown';
    }
}
/** Host-only, authenticated, read-only metadata for the WeChat client. */
let WechatHostInfoService = (() => {
    let _classSuper = TypertRemoteService;
    let _instanceExtraInitializers = [];
    let _otherEndpoint_decorators;
    let _describe_decorators;
    return class WechatHostInfoService extends _classSuper {
        static {
            const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
            _otherEndpoint_decorators = [Remote('otherEndpoint')];
            _describe_decorators = [Remote('describe')];
            __esDecorate(this, null, _otherEndpoint_decorators, { kind: "method", name: "otherEndpoint", static: false, private: false, access: { has: obj => "otherEndpoint" in obj, get: obj => obj.otherEndpoint }, metadata: _metadata }, null, _instanceExtraInitializers);
            __esDecorate(this, null, _describe_decorators, { kind: "method", name: "describe", static: false, private: false, access: { has: obj => "describe" in obj, get: obj => obj.describe }, metadata: _metadata }, null, _instanceExtraInitializers);
            if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata });
        }
        gateRuntime = __runInitializers(this, _instanceExtraInitializers);
        privateUpdatesReady;
        constructor(ctx, config = {}) {
            super(ctx, 'wechatHost');
            this.gateRuntime = config.gateRuntime;
            this.privateUpdatesReady = config.privateUpdatesReady;
        }
        /** Explicit, optional read via the existing authenticated DSH channel only. */
        async otherEndpoint(request, signal) {
            void request;
            return readOtherEndpointInfo({ home: agentDshHome(this.ctx), scope: agentProfileScope(this.ctx), signal });
        }
        async describe(request, signal) {
            void request;
            signal.throwIfAborted();
            const descriptor = loadAgentDescriptor(this.ctx);
            const voice = nodeVoiceMethods(this.ctx);
            const schedulesService = this.ctx.get('wechatSchedules');
            let schedules;
            let accountAvailable = false;
            let pluginManagerAvailable = false;
            let displayAvailable = false;
            try {
                accountAvailable = this.ctx.get('wechatAccount')?.available() === true;
            }
            catch { /* optional only */ }
            try {
                displayAvailable = this.ctx.get('wechatDisplay')?.available() === true;
            }
            catch { /* optional only */ }
            try {
                pluginManagerAvailable = this.ctx.get('wechatPlugins')?.status().supported === true;
            }
            catch { /* optional only */ }
            // Auxiliary UI metadata must never block an otherwise healthy connection.
            // This local accessor does not touch tasks, storage or another endpoint.
            try {
                schedules = schedulesService?.status?.();
            }
            catch { /* fall back to the optional status RPC */ }
            return {
                ok: true,
                value: {
                    startupDirectory: startupDirectory(this.ctx),
                    computerName: hostname(),
                    pluginVersion: PLUGIN_VERSION,
                    installedPluginVersion: installedPluginVersion(),
                    hostArch: process.arch,
                    updateProtocolVersion: 1,
                    descriptorVersion: descriptor.schemaVersion,
                    hostId: descriptor.hostId,
                    agentInstanceId: descriptor.agentInstanceId,
                    agentKind: descriptor.agentKind,
                    agentName: descriptor.agentName,
                    agentVersion: descriptor.agentVersion,
                    hostPlatform: descriptor.hostPlatform,
                    capabilities: [...descriptor.capabilities, ...(this.privateUpdatesReady?.() ? [{ id: 'human.private-updates', version: 1 }] : []),
                        ...mobileSessionCapabilities(this.ctx),
                        ...(hasTimeline(this.ctx) && resolveTypertGateway(this.ctx) ? [
                            { id: 'session.timeline-reports', version: 1 }, { id: 'session.timeline-trees', version: 1 },
                        ] : []),
                        ...(voice.reading || voice.recognition ? [{ id: 'dsh.voice', version: 1 }] : []),
                        ...(resolveTypertGateway(this.ctx) ? [{ id: 'wechat.attachment-reference', version: 1 }] : []),
                        ...(this.ctx.get('wechatClawbot')?.available?.() ? [{ id: 'wechat.clawbot', version: 1 }] : []),
                        // Availability of our client adapter is separate from the native
                        // automation plugin's switch, carried in the lightweight snapshot.
                        ...(schedulesService ? [{ id: 'dsh.schedules', version: 1 }] : []),
                        ...(pluginManagerAvailable ? [{ id: PLUGINS_CAPABILITY, version: 1 }] : []),
                        ...(displayAvailable ? [{ id: DISPLAY_CAPABILITY, version: 1 }] : []),
                        ...(accountAvailable ? [{ id: ACCOUNT_CAPABILITY, version: 1 }] : [])],
                    ...(schedules ? { schedules } : {}),
                    ...(this.gateRuntime ? { gate: this.gateRuntime() } : {}),
                },
            };
        }
    };
})();
export { WechatHostInfoService };
export default WechatHostInfoService;
