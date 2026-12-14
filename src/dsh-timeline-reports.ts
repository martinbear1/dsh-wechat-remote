import type { TypertGatewayLike } from './dsh-protocol-compat.js'

type Row = Record<string, unknown>
const record = (v: unknown): Row | undefined => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Row : undefined
const validId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512
function reportTime(value: unknown): number | undefined {
  const time = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof time === 'number' && Number.isFinite(time) ? time : undefined
}
const PAGE_SIZE = 12
export function hasTimeline(ctx: { get(name: string): unknown }) {
  try { return typeof record(ctx.get('timeline'))?.stateOf === 'function' } catch { return false }
}

/** Only the selected report and one page of child titles leave the owner's node. */
export async function timelineReports(gateway: Pick<TypertGatewayLike, 'invoke'>, input: Row, signal: AbortSignal) {
  if (!validId(input.sessionId) || [input.report, input.before, input.tree, input.task].some(v => v !== undefined && !validId(v))) throw Error('invalid query')
  const native = record(await gateway.invoke({namespace:'session', method:'projections', args:{request:{sessionId:input.sessionId}}, signal}))
  signal.throwIfAborted()
  const view = record(record(native?.values)?.timeline)
  if (native?.kind !== 'sequenced' || !Array.isArray(view?.reports)) throw Error('projection unavailable')
  if (input.section === 'trees') return taskPage(view, input)
  const byId = new Map<string, Row>()
  for (const value of view.reports) {
    const row = record(value)
    if (row && validId(row.id)) byId.set(row.id, row)
  }
  const selected = typeof input.report === 'string' ? byId.get(input.report) : undefined
  if (input.report && !selected) throw Error('report unavailable')
  const children = selected && Array.isArray(selected.children) ? new Set(selected.children) : undefined
  const rows = [...byId].filter(([id]) => !selected || children?.has(id)).sort((a,b) =>
    (reportTime(b[1].end) ?? -Infinity) - (reportTime(a[1].end) ?? -Infinity) || a[0].localeCompare(b[0]))
  const offset = input.before ? rows.findIndex(([id]) => id === input.before) : -1
  if (input.before && offset < 0) throw Error('cursor expired')
  const items = rows.slice(offset + 1, offset + PAGE_SIZE + 1).map(([id, row]) => ({
    id, start: reportTime(row.start), end: reportTime(row.end), level: row.level, title: summaryLines(row, 'progress')[0]?.slice(0,120) || '区间报告'
  }))
  const next = offset + 1 + items.length < rows.length ? items[items.length - 1]?.id : undefined
  return { items, next, report: selected ? { id: selected.id, end: reportTime(selected.end),
    progress: summaryLines(selected, 'progress'), uncertainties: summaryLines(selected, 'uncertainties'),
    userActions: summaryLines(selected, 'userActions') } : null }
}
function summaryLines(report: Row, field: string): string[] {
  const values = record(report.summary)?.[field]
  return Array.isArray(values) ? values.filter((v): v is string => typeof v === 'string').slice(0, 5).map(text => text.slice(0,600)) : []
}

function taskPage(view: Row, input: Row) {
  if (!Array.isArray(view.trees) || (input.task && !input.tree)) throw Error('invalid tree query')
  const trees = view.trees as Tree[]
  const tree = trees.find(value => value.id === input.tree)
  if (input.tree && !tree) throw Error('tree unavailable')
  const task = tree?.tasks.find(value => value.id === input.task && value.status !== 'retired')
  if (input.task && !task) throw Error('task unavailable')
  const children = new Map<string | null, Task[]>()
  for (const value of tree?.tasks ?? []) {
    if (value.status === 'retired') continue
    const siblings = children.get(value.parent)
    if (siblings) siblings.push(value)
    else children.set(value.parent, [value])
  }
  const rows = tree ? children.get(task?.id ?? null) ?? [] : trees
  const last = input.before ? rows.findIndex(row => row.id === input.before) : -1
  if (input.before && last === -1) throw Error('cursor expired')
  const measure = (value: Task): { fraction: number, status: string } => {
    const nested = children.get(value.id)
    if (!nested) return { fraction: value.status === 'done' ? 1 : value.done[0] / value.done[1], status: value.status }
    const largest = Math.max(...nested.map(child => child.timeShare))
    let total = 0, weighted = 0
    const states = new Set<string>()
    for (const child of nested) {
      const result = measure(child), weight = child.timeShare / largest
      total += weight
      weighted += result.fraction * weight
      states.add(result.status)
    }
    const status = states.size === 1 && states.has('done') ? 'done' : ['active', 'blocked', 'paused'].find(state => states.has(state)) ?? 'pending'
    return { fraction: weighted / total, status }
  }
  const items = rows.slice(last + 1, last + 1 + PAGE_SIZE).map(row => {
    if (!('status' in row)) return { id: row.id, title: row.title, active: row.id === view.activeTreeId }
    const { fraction, status } = measure(row)
    return { id: row.id, title: row.title, status, percent: Math.round(fraction * 10000) / 100 }
  })
  const detail = task ? { title: task.title, description: task.description, note: task.note, details: task.details }
    : tree ? { title: tree.title, description: tree.description } : null
  return { items, detail, next: last + 1 + items.length < rows.length ? items.at(-1)?.id : undefined }
}

interface Task {
  id: string
  parent: string | null
  title: string
  description: string
  status: string
  done: [number, number]
  timeShare: number
  note: string
  details: string
}
interface Tree { id: string, title: string, description: string, tasks: Task[] }
