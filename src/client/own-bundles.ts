export const bundleNames = ['dsh-wechat-remote', '@harness-remote/dsh-wechat-remote']

export interface BundleReader<T> {
  listBundles(options?: { names: string[] }): Promise<{ ok: boolean; value?: T[] }>
}

/** The 0.3 Client gateway requires one argument. Older gateways reject that
 * argument locally, before sending an RPC. Never retry remote failures. */
export async function readOwnBundles<T>(reader: BundleReader<T>) {
  try {
    return await reader.listBundles({ names: bundleNames })
  } catch (error) {
    if ((error as Error | null)?.message !== 'client api: pluginManager/listBundles expected 0 argument(s), got 1') throw error
    return reader.listBundles()
  }
}
