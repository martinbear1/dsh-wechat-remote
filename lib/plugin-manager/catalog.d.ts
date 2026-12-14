import type { PluginItem } from './protocol.js';
type Row = Record<string, any>;
export interface BuiltinCard {
    row: Row;
    rows: Row[];
    title: string;
    iconKey: PluginItem['iconKey'];
}
export declare function builtinCards(plugins: Row[], forms: Row[]): BuiltinCard[];
export interface CatalogPolicy {
    hidden: ReadonlySet<string>;
    first: readonly string[];
    more: readonly string[];
    source: string;
}
/** Resolve the installation's public pure metadata export, never a profile's
 * third-party browser entry. Older Hosts have no public display policy export. */
export declare function catalogPolicy(profile: unknown, bundles: Row[]): Promise<CatalogPolicy>;
export declare function visibleBundles(bundles: Row[], plugins: Row[], policy: CatalogPolicy): Row[];
/** The desktop companion lists these seven bundles. Read installation state from
 * the complete native inventory, including bundles hidden in the general catalog. */
export declare function connectorStates(bundles: Row[], service: unknown): {
    id: string;
    state: string;
}[] | undefined;
/** Format only on demand using the host's public grammar. Older hosts have no such export. */
export declare function installedBundleMention(profile: unknown, bundle: Row, label: string): Promise<string | undefined>;
export {};
