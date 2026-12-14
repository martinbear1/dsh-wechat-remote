import { type AssistantDefinition } from './definition.js';
import type { NativeAssistantPreview } from './types.js';
import { type GroupToolAvailability } from '../human-tools/availability.js';
export type Row = Record<string, unknown>;
export interface Host {
    get(name: string): unknown;
}
export interface Presets {
    readonly defaultId: string;
    list(): Promise<unknown>;
    readDocument(id: string): Promise<unknown>;
    compositionInventory(): Promise<unknown>;
    acquireScope?(id: string): Promise<{
        key: object;
        [Symbol.asyncDispose](): Promise<void>;
    }>;
}
/** Native YAML reader is injectable for hosts with bundled module resolution.
 * It reads native declarations only; no model supplies YAML to this boundary. */
export interface NativePresetCodec {
    load(content: string): unknown;
}
export declare const isRow: (value: unknown) => value is Row;
/** Only errors constructed here have wording safe for catalog projection.
 * Native fs/module/service failures may contain private host paths or config. */
export declare class NativeAdapterError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare const error: (code: string, message: string) => NativeAdapterError;
export declare const digest: (value: string) => string;
export declare const idValid: (value: unknown) => value is string;
export declare const moduleName = "@deepseek-ai/dsh-agent-preset";
export declare const COLLABORATION_COMPONENT_ID = "harness-collaboration";
declare const collaborationModules: readonly ["dsh-wechat-remote/collaboration", "@harness-remote/dsh-wechat-remote/collaboration"];
/** The Desktop bundle contains this core under native/. Its public outer
 * self-reference must be used by separately installed preset packages; the CLI
 * core instead owns its scoped npm name. Never infer this from another profile. */
export declare function nativeCollaborationModule(): typeof collaborationModules[number];
/** Check the actual retained native preset scope, never host-global tools or
 * skills and never an Agent creation. Startup probes must not call this: a
 * collaboration component can still be waiting for its shared service. */
export declare function nativeAssistantCapabilityState(host: Host, presetId: string, signal: AbortSignal): Promise<GroupToolAvailability>;
export declare const canonical: (value: unknown) => string;
export declare const nativeAssistantCompositionDigest: (value: unknown) => string;
export declare function parseNativeAssistantBase(codec: NativePresetCodec, document: unknown, expected: string): Row[];
export declare function collaborationComposition(plugins: Row[]): Row | undefined;
export declare function transformNativeAssistantBase(base: Row[], definition: AssistantDefinition): Row[];
/** Validate a persisted plan before a core accepts it from its local ledger.
 * This is structural integrity, NOT owner approval or proof that the inherited
 * composition is still current. install additionally rebuilds from the native
 * registry; the caller still owns signed/expiring explicit approval. */
export declare function validateNativeAssistantPreview(value: unknown): NativeAssistantPreview;
export declare function nativeAssistantCodec(anchor: string): Promise<NativePresetCodec>;
export {};
