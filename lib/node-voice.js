import { randomUUID } from 'node:crypto';
const RECORDING_SECONDS = 16;
const PCM_BYTES_PER_SECOND = 32000;
const WAV_HEADER_BYTES = 44;
const MAX_IDLE_MS = 45000;
const FRAMES_PER_PULL = 4;
const UNPLAYED_FRAMES = 16;
const MAX_FRAME_BASE64 = 25600; // 200 ms of 48 kHz mono PCM16, base64-encoded.
const encodedRecordingSize = (seconds) => 4 * Math.ceil((seconds * PCM_BYTES_PER_SECOND + WAV_HEADER_BYTES) / 3);
const row = (value) => value !== null && typeof value === 'object' ? value : {};
const integer = (value) => Number.isSafeInteger(value);
const identifier = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512;
class VoiceInputError extends Error {
}
const errorLabels = new Map([
    ['quota-exceeded', '电脑节点的语音服务余额不足'],
    ['rate-limited', '电脑节点的语音请求过于频繁，请稍后再试'],
    ['readAloud/stale-plan', '回复或音色已更新，请重新选择朗读'],
    ['sign-in-required', '请先在电脑端登录语音服务'],
    ['api-key-invalid', '请检查电脑端语音服务的登录状态'],
    ['permission-denied', '当前连接没有语音权限'],
]);
/** Upstream diagnostics may include provider or account details. */
export function voiceError(error) {
    const envelope = row(error);
    const message = error instanceof VoiceInputError ? error.message :
        errorLabels.get(String(row(envelope.details).code)) ?? errorLabels.get(String(envelope.code)) ?? '电脑节点语音服务暂不可用';
    return { code: 'wechat/node-voice', message };
}
/** Only advertise methods registered by this running host; hot removal takes effect on the next call. */
export function nodeVoiceMethods(ctx) {
    try {
        const local = ctx.get('typert')?.local;
        const present = (name) => Boolean(local?.get(name));
        return {
            reading: ['readAloud/follow', 'readAloud/plan', 'readAloud/synthesize'].every(present),
            recognition: ['speech/catalog', 'speech/transcribe'].every(present),
        };
    }
    catch {
        return { reading: false, recognition: false };
    }
}
function isPlan(value) {
    const p = row(value);
    return integer(p.seq) && p.seq >= 0 && identifier(p.voice)
        && integer(p.sampleRate) && p.sampleRate >= 8000 && p.sampleRate <= 48000
        && integer(p.dispatchBelowMs) && p.dispatchBelowMs >= 0
        && Array.isArray(p.segments) && p.segments.length <= 4096 && p.segments.every(s => {
        const { start, end } = row(s);
        return integer(start) && integer(end) && start >= 0 && end > start;
    });
}
/** Created per authenticated tunnel. Native session targets replace any client-supplied text, range, voice or principal. */
export class NodeVoice {
    gateway;
    methods;
    reading;
    planning = false;
    transcribing = false;
    lifetime = new AbortController();
    constructor(gateway, methods) {
        this.gateway = gateway;
        this.methods = methods;
    }
    async readingReady(signal) {
        const observation = new AbortController();
        const feed = await this.gateway.stream({ namespace: 'readAloud', method: 'follow', args: {},
            signal: AbortSignal.any([signal, observation.signal]) });
        const iterator = feed[Symbol.asyncIterator]();
        try {
            return row((await iterator.next()).value).state === 'ready';
        }
        finally {
            observation.abort();
            await iterator.return?.();
        }
    }
    async recognitionRoute(signal) {
        const catalog = row(await this.gateway.invoke({ namespace: 'speech', method: 'catalog', args: {}, signal }));
        const providers = Array.isArray(catalog.providers) ? catalog.providers.map(row) : [];
        const selection = row(catalog.selection);
        const provider = providers.find(item => item.id === selection.providerId);
        if (!provider || !identifier(provider.id) || (provider.location !== 'cloud' && provider.location !== 'host-local'))
            return null;
        const { maxDurationSeconds, maxAudioBytes } = catalog;
        const phase = row(provider.preparation).phase;
        if (!['ready', 'standby', 'waking'].includes(String(phase)) || typeof maxDurationSeconds !== 'number' || !Number.isFinite(maxDurationSeconds)
            || !integer(maxAudioBytes) || !Array.isArray(provider.languages) || !identifier(selection.language))
            return null;
        const durationFromBytes = Math.floor((maxAudioBytes - WAV_HEADER_BYTES) / PCM_BYTES_PER_SECOND);
        const seconds = Math.min(RECORDING_SECONDS, Math.floor(maxDurationSeconds), durationFromBytes);
        const language = provider.languages.includes(selection.language) ? selection.language : 'auto';
        if (seconds < 1 || !provider.languages.includes(language))
            return null;
        const name = typeof provider.name === 'string' ? provider.name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 80) : '';
        return { providerId: provider.id, location: provider.location, name, language, seconds };
    }
    release(reading, failure) {
        if (this.reading === reading)
            this.reading = undefined;
        clearTimeout(reading.timer);
        reading.stop.abort();
        const window = reading.window;
        reading.window = undefined;
        window?.resume?.();
        window?.peer.close(failure ? 4001 : 1001, failure ?? '朗读已停止');
        const reader = reading.reader;
        reading.reader = undefined;
        void Promise.resolve(reader?.return?.()).catch(() => { });
    }
    renew(reading) {
        clearTimeout(reading.timer);
        reading.timer = setTimeout(() => this.release(reading), MAX_IDLE_MS);
        reading.timer.unref();
    }
    async begin(input, signal) {
        const { sessionId, messageId } = input;
        if (this.planning || this.reading || !identifier(sessionId) || !identifier(messageId)) {
            throw new VoiceInputError('请先结束当前朗读或重新选择回复');
        }
        this.planning = true;
        try {
            if (!await this.readingReady(signal))
                throw new VoiceInputError('电脑端朗读尚未就绪');
            const target = { sessionId, messageId };
            const plan = await this.gateway.invoke({ namespace: 'readAloud', method: 'plan', args: { target }, signal });
            signal.throwIfAborted();
            if (!isPlan(plan))
                throw new VoiceInputError('电脑端朗读计划不完整');
            if (!plan.segments.length)
                return { empty: true };
            const reading = { id: randomUUID(), target, plan, stop: new AbortController(), segment: 0, serial: 0,
                busy: false, streaming: input.stream === true, lastFrames: 0 };
            this.reading = reading;
            this.renew(reading);
            return { id: reading.id, sampleRate: plan.sampleRate, dispatchBelowMs: plan.dispatchBelowMs,
                ...(reading.streaming ? { stream: true } : {}) };
        }
        finally {
            this.planning = false;
        }
    }
    async pull(input, signal) {
        const reading = this.reading;
        if (!reading || reading.streaming || reading.id !== input.id || reading.busy || reading.serial !== input.serial) {
            throw new VoiceInputError('朗读进度已变化，请重新开始');
        }
        reading.busy = true;
        this.renew(reading);
        const abort = () => this.release(reading);
        signal.addEventListener('abort', abort, { once: true });
        try {
            if (!reading.reader) {
                const { seq, voice, segments } = reading.plan;
                const { start, end } = segments[reading.segment];
                const request = { ...reading.target, seq, voice, start, end };
                const feed = await this.gateway.stream({ namespace: 'readAloud', method: 'synthesize', args: { request }, signal: reading.stop.signal });
                reading.reader = feed[Symbol.asyncIterator]();
            }
            const frames = [];
            let boundary = false;
            while (frames.length < FRAMES_PER_PULL) {
                reading.stop.signal.throwIfAborted();
                const result = await reading.reader.next();
                if (result.done) {
                    reading.reader = undefined;
                    reading.segment += 1;
                    boundary = true;
                    break; // Allow the client to drain playback before dispatching another paid segment.
                }
                const pcm = row(result.value).pcm;
                if (typeof pcm !== 'string' || !pcm.length || pcm.length > MAX_FRAME_BASE64)
                    throw new VoiceInputError('电脑端音频帧无效');
                frames.push(pcm);
            }
            reading.stop.signal.throwIfAborted();
            const done = reading.segment === reading.plan.segments.length;
            const serial = reading.serial++;
            if (done)
                this.release(reading);
            else
                this.renew(reading);
            return { frames, serial, boundary, done };
        }
        catch (error) {
            this.release(reading);
            throw error;
        }
        finally {
            reading.busy = false;
            signal.removeEventListener('abort', abort);
        }
    }
    /** OPEN authorizes exactly one native segment. Closing the virtual stream can never advance a reading. */
    openSegment(id, segment, priorFrames, peer) {
        const reading = this.reading;
        if (!peer.sendBinary || !this.methods().reading || !reading?.streaming || reading.id !== id
            || reading.window || reading.segment !== segment || reading.lastFrames !== priorFrames) {
            throw new VoiceInputError('朗读进度已变化，请重新开始');
        }
        const window = { peer, sent: 0, played: 0 };
        reading.window = window;
        this.renew(reading);
        const run = async () => {
            const { seq, voice, segments, sampleRate } = reading.plan;
            const { start, end } = segments[segment];
            const request = { ...reading.target, seq, voice, start, end };
            const signal = reading.stop.signal;
            const feed = await this.gateway.stream({ namespace: 'readAloud', method: 'synthesize', args: { request }, signal });
            signal.throwIfAborted();
            reading.reader = feed[Symbol.asyncIterator]();
            for (;;) {
                if (window.sent - window.played >= UNPLAYED_FRAMES) {
                    await new Promise(resolve => { window.resume = resolve; });
                    window.resume = undefined;
                }
                signal.throwIfAborted();
                const frame = await reading.reader.next();
                signal.throwIfAborted();
                if (frame.done)
                    break;
                const pcm = row(frame.value).pcm;
                if (typeof pcm !== 'string' || pcm.length > MAX_FRAME_BASE64)
                    throw new VoiceInputError('电脑端音频帧无效');
                const bytes = Buffer.from(pcm, 'base64');
                if (!bytes.length || bytes.length % 2 || bytes.length > Math.ceil(sampleRate / 5) * 2)
                    throw new VoiceInputError('电脑端音频帧无效');
                window.sent++;
                peer.sendBinary(bytes);
                this.renew(reading);
            }
            reading.reader = undefined;
            reading.window = undefined;
            reading.lastFrames = window.sent;
            reading.segment++;
            const done = reading.segment === segments.length;
            if (done)
                this.release(reading);
            else
                this.renew(reading);
            peer.close(1000, done ? 'done' : 'next');
        };
        void run().catch(error => { if (reading.window === window)
            this.release(reading, voiceError(error).message); });
        return () => { if (reading.window === window)
            this.release(reading); };
    }
    played(input) {
        const r = this.reading, w = r?.window;
        // A final ACK may arrive after the segment ended. Receipts cannot dispatch any native work.
        if (!r || !w || r.id !== input.id || r.segment !== input.segment)
            return {};
        if (!integer(input.frames) || input.frames < 0 || input.frames > w.sent)
            throw new VoiceInputError('朗读进度无效');
        if (input.frames > w.played) {
            w.played = input.frames;
            this.renew(r);
            w.resume?.();
        }
        return {};
    }
    async transcribe(input, signal) {
        const { audio } = input;
        if (this.transcribing || typeof audio !== 'string' || !audio.length || audio.length > encodedRecordingSize(RECORDING_SECONDS)) {
            throw new VoiceInputError('录音过长或正在识别');
        }
        this.transcribing = true;
        try {
            const route = await this.recognitionRoute(signal);
            if (!route || audio.length > encodedRecordingSize(route.seconds))
                throw new VoiceInputError('电脑端识别不可用或录音超长');
            const confirmed = row(input.recognition);
            // Older phones have consented specifically to DeepSeek cloud ASR. Every
            // newer recording pins the provider, destination and language shown at start.
            const matches = input.action === 'transcribe' ? route.location === 'cloud' && route.providerId === 'deepseek-asr' :
                confirmed.providerId === route.providerId && confirmed.location === route.location && confirmed.language === route.language;
            if (!matches)
                throw new VoiceInputError('节点识别服务已变更，请重新开始录音');
            signal.throwIfAborted();
            const request = { providerId: route.providerId, language: route.language, audioBase64: audio };
            const { text } = row(await this.gateway.invoke({ namespace: 'speech', method: 'transcribe', args: { request }, signal }));
            signal.throwIfAborted();
            if (typeof text !== 'string' || text.length > 65536)
                throw new VoiceInputError('电脑端未返回有效的识别结果');
            return { text };
        }
        finally {
            this.transcribing = false;
        }
    }
    async call(input, incoming) {
        const signal = AbortSignal.any([incoming, this.lifetime.signal]);
        signal.throwIfAborted();
        if (input.action === 'stop') {
            if (this.reading && this.reading.id === input.id)
                this.release(this.reading);
            return {};
        }
        const caps = this.methods();
        if (input.action === 'status') {
            const [reading, recognition] = await Promise.all([
                caps.reading && input.recordingOnly !== true ? this.readingReady(signal).catch(() => false) : false,
                caps.recognition ? this.recognitionRoute(signal).catch(() => null) : null,
            ]);
            return { reading, recordingSeconds: recognition?.location === 'cloud' && recognition.providerId === 'deepseek-asr' ? recognition.seconds : 0,
                ...(input.recognitionVersion === 2 ? { recognitionVersion: 2, recognition } : {}) };
        }
        if (input.action === 'begin' && caps.reading)
            return this.begin(input, signal);
        if (input.action === 'pull' && caps.reading)
            return this.pull(input, signal);
        if (input.action === 'played' && caps.reading)
            return this.played(input);
        if (['transcribe', 'transcribe-selected'].includes(String(input.action)) && caps.recognition)
            return this.transcribe(input, signal);
        throw new VoiceInputError('此电脑未启用对应语音功能');
    }
    dispose() {
        this.lifetime.abort();
        if (this.reading)
            this.release(this.reading);
    }
}
