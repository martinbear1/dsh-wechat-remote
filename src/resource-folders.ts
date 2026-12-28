import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
type FsTarget = {targetKey: string; displayPath: string}
type HostFiles = {
  resolve(path: string, options: {signal: AbortSignal}): Promise<FsTarget>
  contains(base: FsTarget, target: FsTarget): boolean
  processPath(target: FsTarget): string
  listDir(dir: FsTarget, signal: AbortSignal): Promise<{name:string; type:string; size?:number; target:FsTarget}[]>
}

type FolderRegistry = {
  resolveBySession(scope: string): {defaultEnvironmentId: string} | undefined
  environments?: {get(id: string): {resources: {kind: string; path: string}[]} | undefined}
}
export type FolderRef = {environment?: string; root: string; hostId?: string}
export type ResourceFolder = FolderRef & { explicitLocation: boolean; supplemental: boolean }
type Binding = {host: {kind: 'local'} | {kind:'exec-host'; id:string}; rootDir: string}
type FileScope = {workspaceRoot?: string; roots?: readonly Binding[]}
type FileScopes = {scopeOf(scope: string, signal: AbortSignal): Promise<FileScope | undefined>}
type FileRegistry = {
  local?: {get(key: string): {parameters?: {wire?: string}[]} | undefined}
  lookups?: {get(key: string): {resolve(id: string): Promise<FileScope | undefined>} | undefined}
}

export function folderPaths(root: string) {
  return root.startsWith('/') && !root.startsWith('//') ? path.posix : path.win32
}
function inside(root: string, location: string): boolean {
  const paths = folderPaths(root)
  const relative = paths.relative(root, location)
  return relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative)
}

export async function sessionFolders(host: Context, scope: string, signal: AbortSignal): Promise<ResourceFolder[]> {
  if (typeof scope !== 'string' || !scope || scope.length > 256) throw new Error('会话无效')
  signal.throwIfAborted()
  const files = host.get('workspaceFiles' as never) as FileScopes | undefined
  // Use the same configured lookup as the gateway. A custom composition may
  // authorize several bindings even when the default scopeOf() returns one.
  const typert = host.get('typert' as never) as FileRegistry | undefined
  const parameters = typert?.local?.get?.('workspaceFiles/list')?.parameters
  const registry = host.get('workspaceRegistry' as never) as FolderRegistry | undefined
  // For legacy single-root hosts the list/stat/read call already checks the
  // Session scope. No extra persistence or projection read is needed.
  if (!registry?.environments && parameters?.some(p => p.wire === 'path')) return []
  let scoped: FileScope | undefined
  if (parameters?.some(p => p.wire === 'location')) {
    scoped = await typert?.lookups?.get('workspaceFileScope')?.resolve(scope)
    if (!scoped?.roots) throw new Error('会话工作区范围暂不可用')
  } else scoped = await files?.scopeOf?.(scope, signal)
  signal.throwIfAborted()
  if (!scoped) return []
  const environment = registry?.resolveBySession?.(scope)?.defaultEnvironmentId
  const folders: ResourceFolder[] = []
  const explicitLocation = Array.isArray(scoped.roots)
  function add(root: string, supplemental: boolean, hostId?: string) {
    const paths = folderPaths(root)
    if (!paths.isAbsolute(root)) throw new Error('宿主未返回绝对工作区目录')
    root = paths.normalize(root)
    if (!folders.some(f => f.hostId === hostId && paths.relative(f.root,root) === ''))
      folders.push({environment,root,hostId,explicitLocation,supplemental})
  }
  if (scoped.roots) {
    for (const {host,rootDir} of scoped.roots) {
      if (host.kind === 'local') add(rootDir,false)
      else if (host.kind === 'exec-host' && host.id) add(rootDir,false,host.id)
      else throw new Error('无法识别会话的执行主机')
    }
    if (!folders.length) throw new Error('此会话没有可用的工作区目录')
  } else {
    if (!environment || !registry?.environments || !scoped.workspaceRoot) return []
    add(scoped.workspaceRoot,false)
  }
  // Environment resources are local. A remote-only Session cannot browse the connector's filesystem.
  if (environment && folders.length === 1 && folders[0].hostId === undefined) {
    for (const resource of registry?.environments?.get(environment)?.resources ?? []) {
      if (resource.kind === 'dir' && path.isAbsolute(resource.path)) add(resource.path,true)
    }
  }
  return folders
}

export function folderForPath(folders: readonly ResourceFolder[], absolute: string, hostId?: string) {
  return folders.reduce<ResourceFolder | undefined>((best, folder) =>
    folder.hostId === hostId && inside(folder.root,absolute) && (!best || folder.root.length > best.root.length)
      ? folder : best, undefined)
}

export function folderNames(folders: readonly ResourceFolder[]) {
  const names = new Map(folders.map(f => [f,folderPaths(f.root).basename(f.root) || f.root]))
  let pending = folders.map(f => ({f,parent:folderPaths(f.root).dirname(f.root)}))
  while (pending.length) {
    const counts = new Map<string, number>()
    for (const {f} of pending) {
      const key = JSON.stringify([f.hostId,names.get(f)])
      counts.set(key,(counts.get(key) ?? 0) + 1)
    }
    pending = pending.filter(({f}) => counts.get(JSON.stringify([f.hostId,names.get(f)]))! > 1 && names.get(f) !== f.root)
    for (const item of pending) {
      const paths = folderPaths(item.f.root)
      const parentName = paths.basename(item.parent)
      names.set(item.f,parentName ? paths.join(parentName,names.get(item.f)!) : item.f.root)
      item.parent = paths.dirname(item.parent)
    }
  }
  for (const f of folders) if (f.hostId) names.set(f,names.get(f)+' · '+f.hostId)
  return names
}

export function assertFolder(folders: readonly ResourceFolder[], ref: FolderRef) {
  const folder = folders.find(f => f.environment === ref.environment && f.root === ref.root && f.hostId === ref.hostId)
  if (!folder) throw new Error('工作区目录已变化，请重新打开文件栏')
  return folder
}

// Use the composed Host filesystem for an explicitly registered secondary folder.
// Verify both the saved physical root and each resolved target, including junctions.
export async function folderDirectory(host: Context, root: string, location: string, signal: AbortSignal) {
  const fs = host.get('fs' as never) as HostFiles | undefined
  if (!fs) throw new Error('此节点暂不支持浏览附加目录')
  const absolute = path.resolve(root, location)
  if (!inside(root, absolute)) throw new Error('文件不在所选工作区目录')
  const base = await fs.resolve(root, {signal})
  const dir = await fs.resolve(absolute, {signal})
  if (path.relative(root, fs.processPath(base)) !== '' || !fs.contains(base, dir))
    throw new Error('工作区目录位置已变化')
  const physical = fs.processPath(dir)
  return {fs, base, dir, relative:path.relative(root, physical).split(path.sep).join('/')}
}
