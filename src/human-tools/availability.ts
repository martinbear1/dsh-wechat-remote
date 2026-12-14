export type GroupToolAvailability = 'direct' | 'program' | 'unknown'
export const PROGRAM_GROUP_STATUS = '群协作组件已挂载。编程模式的可用工具以当前会话声明为准。'

/** Applied registrations describe ownership. Only the selected native root
 * can confirm direct admission, and the PTC program's SDK governs bindings. */
export function groupToolAvailability(host: { get(name: string): unknown }, scope: object, names: readonly string[]): GroupToolAvailability {
  const tools = host.get('tools') as { get?(name: string, scope: object): unknown; setRoot?: unknown } | undefined
  if (!names.length || !tools?.get) return 'unknown'
  try {
    if (names.every(name => tools.get!(name, scope))) return 'direct'
    if (typeof tools.setRoot !== 'function' || !tools.get('run_code', scope)) return 'unknown'
    const service = host.get('humanTools') as { hasMountedTools?(scope: object, names: readonly string[]): boolean } | undefined
    if (service?.hasMountedTools?.(scope, names)) return 'program'
  } catch { /* A detached or restricted scope supplies no usable evidence. */ }
  return 'unknown'
}
