export type GroupToolAvailability = 'direct' | 'program' | 'unknown';
export declare const PROGRAM_GROUP_STATUS = "\u7FA4\u534F\u4F5C\u7EC4\u4EF6\u5DF2\u6302\u8F7D\u3002\u7F16\u7A0B\u6A21\u5F0F\u7684\u53EF\u7528\u5DE5\u5177\u4EE5\u5F53\u524D\u4F1A\u8BDD\u58F0\u660E\u4E3A\u51C6\u3002";
/** Applied registrations describe ownership. Only the selected native root
 * can confirm direct admission, and the PTC program's SDK governs bindings. */
export declare function groupToolAvailability(host: {
    get(name: string): unknown;
}, scope: object, names: readonly string[]): GroupToolAvailability;
