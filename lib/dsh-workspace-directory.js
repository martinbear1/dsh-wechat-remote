export function workspaceDirectory(registry, workspace) {
    const path = workspace.defaultEnvironmentId === undefined
        ? workspace.path
        : registry.environments?.mainDirectory(workspace.defaultEnvironmentId);
    return typeof path === 'string' && path.length > 0 ? path : undefined;
}
