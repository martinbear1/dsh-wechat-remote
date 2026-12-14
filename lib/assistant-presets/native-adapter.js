/** Kept for existing package consumers. New entry points import their owner directly. */
export { createNativeAssistantAdapter } from './native-installation.js';
export { COLLABORATION_COMPONENT_ID, nativeCollaborationModule, nativeAssistantCapabilityState, nativeAssistantCodec, nativeAssistantCompositionDigest, parseNativeAssistantBase, transformNativeAssistantBase, validateNativeAssistantPreview } from './native-preset.js';
import { nativeAssistantCapabilityState } from './native-preset.js';
/** The 1.7.20 boolean contract admits only directly visible tools. */
export async function nativeAssistantCapabilitiesReady(host, presetId, signal) {
    try {
        return await nativeAssistantCapabilityState(host, presetId, signal) === 'direct';
    }
    catch {
        return false;
    }
}
