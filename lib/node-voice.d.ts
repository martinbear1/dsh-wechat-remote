import type { Context } from '@deepseek-ai/cordis';
import type { TypertGatewayLike } from './dsh-protocol-compat.js';
import type { LegacyRealtimePeer } from './dsh-realtime-compat.js';
type Row = Record<string, unknown>;
type Gateway = Pick<TypertGatewayLike, 'invoke' | 'stream'>;
/** Upstream diagnostics may include provider or account details. */
export declare function voiceError(error: unknown): {
    code: string;
    message: string;
};
/** Only advertise methods registered by this running host; hot removal takes effect on the next call. */
export declare function nodeVoiceMethods(ctx: Context): {
    reading: boolean;
    recognition: boolean;
};
/** Created per authenticated tunnel. Native session targets replace any client-supplied text, range, voice or principal. */
export declare class NodeVoice {
    private readonly gateway;
    private readonly methods;
    private reading?;
    private planning;
    private transcribing;
    private readonly lifetime;
    constructor(gateway: Gateway, methods: () => ReturnType<typeof nodeVoiceMethods>);
    private readingReady;
    private recognitionRoute;
    private release;
    private renew;
    private begin;
    private pull;
    /** OPEN authorizes exactly one native segment. Closing the virtual stream can never advance a reading. */
    openSegment(id: string, segment: number, priorFrames: number, peer: LegacyRealtimePeer): () => void;
    private played;
    private transcribe;
    call(input: Row, incoming: AbortSignal): Promise<Row>;
    dispose(): void;
}
export {};
