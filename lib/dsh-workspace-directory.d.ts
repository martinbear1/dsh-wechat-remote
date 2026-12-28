/** The workspace registry owns the primary directory. New hosts keep it in
 * the default environment. Never select a workspace by matching folder names. */
type Workspace = {
    path?: string;
    defaultEnvironmentId?: string;
};
type Registry = {
    environments?: {
        mainDirectory(id: string): string;
    };
};
export declare function workspaceDirectory(registry: Registry, workspace: Workspace): string | undefined;
export {};
