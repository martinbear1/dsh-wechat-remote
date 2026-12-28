import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
type FsTarget = {
    targetKey: string;
    displayPath: string;
};
type HostFiles = {
    resolve(path: string, options: {
        signal: AbortSignal;
    }): Promise<FsTarget>;
    contains(base: FsTarget, target: FsTarget): boolean;
    processPath(target: FsTarget): string;
    listDir(dir: FsTarget, signal: AbortSignal): Promise<{
        name: string;
        type: string;
        size?: number;
        target: FsTarget;
    }[]>;
};
export type FolderRef = {
    environment?: string;
    root: string;
    hostId?: string;
};
export type ResourceFolder = FolderRef & {
    explicitLocation: boolean;
    supplemental: boolean;
};
export declare function folderPaths(root: string): path.PlatformPath;
export declare function sessionFolders(host: Context, scope: string, signal: AbortSignal): Promise<ResourceFolder[]>;
export declare function folderForPath(folders: readonly ResourceFolder[], absolute: string, hostId?: string): ResourceFolder | undefined;
export declare function folderNames(folders: readonly ResourceFolder[]): Map<ResourceFolder, string>;
export declare function assertFolder(folders: readonly ResourceFolder[], ref: FolderRef): ResourceFolder;
export declare function folderDirectory(host: Context, root: string, location: string, signal: AbortSignal): Promise<{
    fs: HostFiles;
    base: FsTarget;
    dir: FsTarget;
    relative: string;
}>;
export {};
