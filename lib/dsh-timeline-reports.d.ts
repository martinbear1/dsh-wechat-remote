import type { TypertGatewayLike } from './dsh-protocol-compat.js';
type Row = Record<string, unknown>;
export declare function hasTimeline(ctx: {
    get(name: string): unknown;
}): boolean;
/** Only the selected report and one page of child titles leave the owner's node. */
export declare function timelineReports(gateway: Pick<TypertGatewayLike, 'invoke'>, input: Row, signal: AbortSignal): Promise<{
    items: ({
        id: string;
        title: string;
        active: boolean;
        status?: undefined;
        percent?: undefined;
    } | {
        id: string;
        title: string;
        status: string;
        percent: number;
        active?: undefined;
    })[];
    detail: {
        title: string;
        description: string;
        note: string;
        details: string;
    } | {
        title: string;
        description: string;
        note?: undefined;
        details?: undefined;
    } | null;
    next: string | undefined;
} | {
    items: {
        id: string;
        start: number | undefined;
        end: number | undefined;
        level: unknown;
        title: string;
    }[];
    next: string | undefined;
    report: {
        id: unknown;
        end: number | undefined;
        progress: string[];
        uncertainties: string[];
        userActions: string[];
    } | null;
}>;
export {};
