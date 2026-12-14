import type { NativeAssistantAdapter } from './types.js';
import { type Host, type NativePresetCodec } from './native-preset.js';
export interface NativeAssistantAdapterOptions {
    codec?: NativePresetCodec;
    access?: {
        authorize(): Promise<void>;
        current(): void;
    };
}
/** Public owner-management route, identical to the native plugin page. It
 * intentionally never enters plugin_manager's Agent tool or fabricates its
 * permission context. Main core owns exact preview consent on a private RPC.
 * Native package/compatibility/script checks remain in installBundle. */
export declare function createNativeAssistantAdapter(host: Host, options?: NativeAssistantAdapterOptions): NativeAssistantAdapter;
