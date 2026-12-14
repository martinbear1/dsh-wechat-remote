export declare const bundleNames: string[];
export interface BundleReader<T> {
    listBundles(options?: {
        names: string[];
    }): Promise<{
        ok: boolean;
        value?: T[];
    }>;
}
/** The 0.3 Client gateway requires one argument. Older gateways reject that
 * argument locally, before sending an RPC. Never retry remote failures. */
export declare function readOwnBundles<T>(reader: BundleReader<T>): Promise<{
    ok: boolean;
    value?: T[] | undefined;
}>;
