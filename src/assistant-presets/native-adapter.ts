/** Kept for existing package consumers. New entry points import their owner directly. */
export { createNativeAssistantAdapter, type NativeAssistantAdapterOptions } from './native-installation.js'
export { COLLABORATION_COMPONENT_ID, nativeCollaborationModule, nativeAssistantCapabilityState,
  nativeAssistantCodec, nativeAssistantCompositionDigest, parseNativeAssistantBase, transformNativeAssistantBase,
  validateNativeAssistantPreview, type NativePresetCodec } from './native-preset.js'
import { nativeAssistantCapabilityState, type Host } from './native-preset.js'

/** The 1.7.20 boolean contract admits only directly visible tools. */
export async function nativeAssistantCapabilitiesReady(host: Host, presetId: string, signal: AbortSignal): Promise<boolean> {
  try { return await nativeAssistantCapabilityState(host, presetId, signal) === 'direct' }
  catch { return false }
}
