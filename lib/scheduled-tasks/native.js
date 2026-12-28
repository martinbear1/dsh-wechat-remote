import { createHash } from 'node:crypto';
import { symbols } from '@deepseek-ai/cordis';
import { modernSchedule, modernItems, legacyScheduleItem, scheduleRelated, scheduleTiming } from './modern.js';
export class ScheduleAdapterError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = 'ScheduleAdapterError';
    }
}
function fail(code, message) { throw new ScheduleAdapterError(code, message); }
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (v, key) => Object.prototype.hasOwnProperty.call(v, key);
function keys(v, allowed) {
    if (Object.keys(v).some(key => !allowed.includes(key)))
        fail('invalid_request', '请求包含不支持的字段。');
}
function id(v) {
    if (typeof v !== 'string' || !v || v.trim() !== v || v.length > 512 || /[\u0000-\u001f]/u.test(v))
        fail('invalid_request', '任务或会话标识无效。');
}
function limit(v, fallback) {
    if (v === undefined)
        return fallback;
    if (!Number.isSafeInteger(v) || Number(v) < 1 || Number(v) > 100)
        fail('invalid_request', '每页数量应为 1 至 100。');
    return Number(v);
}
function jsonSize(v) { return Buffer.byteLength(JSON.stringify(v), 'utf8'); }
function record(item) {
    const { sessionId: _sessionId, status: _status, lastDelivery: _lastDelivery, ...value } = item;
    return value;
}
function summary(item) {
    const { prompt: _prompt, ...value } = item;
    return value;
}
function validateCatalog(value) {
    if (!Array.isArray(value) || value.some(item => !object(item)
        || typeof item.id !== 'string' || typeof item.sessionId !== 'string'
        || typeof item.title !== 'string' || typeof item.prompt !== 'string'
        || typeof item.scheduledAt !== 'string' || !['active', 'inactive'].includes(item.status)
        || !['after', 'at', 'every', 'daily', 'weekly', 'cron'].includes(item.kind))) {
        fail('native_unavailable', '当前 DSH 的自动化任务接口暂不兼容。');
    }
}
function content(v) {
    if (own(v, 'title') && (typeof v.title !== 'string' || !v.title.trim() || v.title.trim().length > 120))
        fail('invalid_prompt', '任务名称应为 1 至 120 个字符。');
    // A mobile transport budget, not an official DSH restriction. Never truncate.
    if (own(v, 'prompt') && (typeof v.prompt !== 'string' || !v.prompt.trim() || Buffer.byteLength(v.prompt, 'utf8') > 128 * 1024))
        fail('invalid_prompt', '任务内容不能为空，且不能超过手机端单次传输上限。');
}
/** Only queries live core services. Turning off the official bundle immediately
 * makes future calls unavailable, without deleting its tasks or keeping a
 * stale service reference. Reads never activate Agents or read Session logs. */
export class NativeScheduledTasks {
    host;
    closed = false;
    constructor(host) {
        this.host = host;
    }
    close() { this.closed = true; }
    current() {
        if (this.closed)
            return;
        const service = this.host.get('schedule');
        if (service && typeof service.catalog === 'function' && typeof service.history === 'function')
            return service;
    }
    status() {
        const service = this.current();
        const modern = modernSchedule(service);
        const sessions = this.host.get('sessions'), persistence = this.host.get('sessionPersistence');
        return { supported: true, enabled: !!service, ...(modern ? { protocolVersion: 2 } : {}), historyKind: 'delivery', capabilities: {
                create: !!service && typeof service.create === 'function' && (typeof sessions?.get === 'function' || typeof persistence?.stat === 'function'),
                update: modern || !!service && typeof service.update === 'function', delete: modern || !!service && typeof service.delete === 'function', pause: modern,
                ...(modern ? { editor: true, run: typeof service?.run === 'function', clearEnded: typeof service?.deleteInactive === 'function' } : {}),
            } };
    }
    core() {
        return this.current() ?? fail('schedule_disabled', '此节点未开启 DSH 自动化任务，或原生服务尚未就绪。');
    }
    same(service, signal) {
        signal.throwIfAborted();
        const current = this.current();
        // Cordis returns a fresh contextual proxy on every get(). Its exported
        // original symbol compares provider identity without calling unwrapped
        // methods or bypassing lifecycle/context tracing.
        const identity = (value) => value && (value[symbols.original] ?? value);
        if (identity(current) !== identity(service))
            fail('schedule_disabled', 'DSH 自动化任务状态已变化，请刷新。');
    }
    async catalog(service, signal, version2 = false) {
        const items = await service.catalog();
        this.same(service, signal);
        if (modernSchedule(service)) {
            const values = modernItems(items);
            if (version2)
                return values;
            return values.map(item => legacyScheduleItem(item) ?? fail('operation_unavailable', '此任务使用新版规则，请更新小程序或到电脑端管理。'));
        }
        validateCatalog(items);
        return items;
    }
    async control(action, input, signal) {
        signal.throwIfAborted();
        if (!object(input))
            fail('invalid_request', '请求格式无效。');
        if (action === 'status') {
            keys(input, []);
            return this.status();
        }
        const version2 = input.protocolVersion === 2;
        if (own(input, 'protocolVersion')) {
            if (!version2)
                fail('invalid_request', '任务数据版本不受支持。');
            const { protocolVersion: _version, ...body } = input;
            input = body;
        }
        // Destructuring above preserves an object while avoiding any native option
        // or wire change for released 1.7.14/1.7.15 clients.
        if (!object(input))
            fail('invalid_request', '请求格式无效。');
        const service = this.core();
        const modern = modernSchedule(service);
        if (action === 'sessionFlags') {
            keys(input, ['sessionIds']);
            if (!Array.isArray(input.sessionIds) || input.sessionIds.length > 200)
                fail('invalid_request', '请分批查询当前显示的会话。');
            input.sessionIds.forEach(id);
            const wanted = new Set(input.sessionIds);
            const active = (await this.catalog(service, signal, modern)).filter(item => item.status === 'active');
            return { sessionIds: [...wanted].filter(value => active.some(item => scheduleRelated(item, value))) };
        }
        if (['newDraft', 'createDraft', 'updateDraft', 'customDraft', 'run', 'clearEnded'].includes(action)) {
            if (!version2 || !modern)
                fail('operation_unavailable', '当前插件或 DSH 不支持此操作。');
            if (action === 'newDraft') {
                keys(input, []);
                const { editorView } = await import('./editor.js');
                this.same(service, signal);
                return editorView(this.host);
            }
            if (action === 'clearEnded') {
                keys(input, []);
                if (!service.deleteInactive)
                    fail('operation_unavailable', '当前 DSH 不支持清除已结束任务。');
                this.same(service, signal);
                return service.deleteInactive();
            }
            if (action === 'run') {
                keys(input, ['id']);
                id(input.id);
                if (!service.run)
                    fail('operation_unavailable', '当前 DSH 不支持立即运行。');
                this.same(service, signal);
                return service.run({ id: input.id }, signal);
            }
            keys(input, action === 'createDraft' || action === 'customDraft' && input.id === undefined ? ['draft'] : ['id', 'expected', 'draft']);
            let task;
            if (action === 'updateDraft' || action === 'customDraft' && input.id !== undefined) {
                id(input.id);
                const revision = this.expectedRevision(input.expected, input.id);
                task = await this.modernTask(service, input, signal);
                if (revision !== (task.updatedAt ?? null))
                    return { id: input.id, code: 'schedule_conflict' };
            }
            const { editorRequest } = await import('./editor.js');
            this.same(service, signal);
            const body = editorRequest(input.draft, task, action === 'customDraft', this.host.get('workspaceRegistry'));
            if (action === 'customDraft')
                return body;
            content(body);
            if (task) {
                if (!Object.keys(body).length)
                    return { record: task };
                const result = await service.edit({ id: input.id, action: 'update', patch: body, expectedUpdatedAt: this.expectedRevision(input.expected, input.id) }, undefined, signal);
                return result.code ? result : { record: result };
            }
            if (!service.create)
                fail('operation_unavailable', '当前 DSH 不支持新建任务。');
            return { record: await service.create(body, undefined, signal) };
        }
        if (action === 'catalog') {
            keys(input, ['status', 'sessionId', 'limit', 'cursor']);
            const status = input.status ?? 'all', count = limit(input.limit, 50);
            if (!(version2 && modern ? ['all', 'active', 'paused', 'ended', 'inactive'] : ['all', 'active', 'inactive']).includes(status))
                fail('invalid_request', '任务筛选条件无效。');
            if (input.sessionId !== undefined)
                id(input.sessionId);
            const items = (await this.catalog(service, signal, version2)).filter(item => (status === 'all' || item.status === status
                || status === 'inactive' && item.status === 'ended')
                && (input.sessionId === undefined || scheduleRelated(item, input.sessionId))).map(item => { const { prompt: _prompt, ...value } = item; return value; });
            const revision = createHash('sha256').update(JSON.stringify([status, input.sessionId ?? null, items])).digest('hex');
            let offset = 0;
            if (input.cursor !== undefined) {
                if (typeof input.cursor !== 'string' || input.cursor.length > 256)
                    fail('invalid_request', '分页标识无效。');
                const parts = /^([a-f0-9]{64}):([0-9]+)$/.exec(input.cursor);
                if (!parts)
                    fail('invalid_request', '分页标识无效。');
                if (parts[1] !== revision)
                    fail('catalog_changed', '任务列表已变化，请刷新。');
                offset = Number(parts[2]);
                if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length)
                    fail('invalid_request', '分页标识无效。');
            }
            const page = [];
            let bytes = 0;
            for (let index = offset; index < items.length && page.length < count; index++) {
                const size = jsonSize(items[index]);
                if (bytes + size > 128 * 1024) {
                    if (!page.length)
                        fail('response_too_large', '该任务信息较大，请到电脑端查看。');
                    break;
                }
                page.push(items[index]);
                bytes += size;
            }
            const next = offset + page.length;
            return { items: page, total: items.length, ...(next < items.length ? { nextCursor: `${revision}:${next}` } : {}) };
        }
        if (action === 'detail') {
            keys(input, ['sessionId', 'id']);
            if (!version2 || input.sessionId !== undefined)
                id(input.sessionId);
            id(input.id);
            const item = version2 && modern ? await this.modernTask(service, input, signal)
                : (await this.catalog(service, signal, version2)).find(item => item.id === input.id && (input.sessionId === undefined || scheduleRelated(item, input.sessionId)));
            if (!item)
                fail('schedule_not_found', '任务不存在，或已被删除。');
            const editor = version2 && modern ? (await import('./editor.js')).editorView(this.host, item) : undefined;
            this.same(service, signal);
            return { item, expected: modern ? { id: item.id, updatedAt: item.updatedAt ?? null } : record(item), ...(editor ? { editor } : {}) };
        }
        if (action === 'history') {
            keys(input, ['sessionId', 'id', 'limit', 'before']);
            if (!version2 || input.sessionId !== undefined)
                id(input.sessionId);
            id(input.id);
            if (input.before !== undefined)
                id(input.before);
            if (modern)
                await this.modernTask(service, input, signal);
            const result = await service.history({ ...(!modern ? { sessionId: input.sessionId } : {}), id: input.id,
                ...(input.before === undefined ? {} : { before: input.before }), limit: limit(input.limit, 20) });
            this.same(service, signal);
            return result;
        }
        if (action === 'create') {
            keys(input, ['sessionId', 'request']);
            id(input.sessionId);
            if (!object(input.request))
                fail('invalid_request', '任务规则无效。');
            keys(input.request, ['title', 'prompt', 'after_seconds', 'at', 'every_seconds', 'daily', 'weekly', 'cron', ...(version2 && modern ? ['rrule'] : [])]);
            if (!own(input.request, 'title') || !own(input.request, 'prompt'))
                fail('invalid_prompt', '请填写任务名称和内容。');
            content(input.request);
            if (typeof service.create !== 'function' || !this.status().capabilities.create)
                fail('operation_unavailable', '当前 DSH 不支持从此入口新建任务。');
            const live = this.host.get('sessions')?.get?.(input.sessionId);
            const stored = live ? true : await this.host.get('sessionPersistence')?.stat?.(input.sessionId, { signal });
            this.same(service, signal);
            if (!live && !stored)
                fail('session_not_found', '关联会话不存在，请先选择已有会话。');
            // Native create validates recurrence/time zone/selector and owns all
            // persistence + scheduling. No new Session, prompt or task replay here.
            if (modern)
                return service.create({ title: input.request.title, prompt: input.request.prompt,
                    timing: scheduleTiming(input.request, version2), target: { kind: 'session', sessionId: input.sessionId } }, undefined, signal);
            return service.create(input.sessionId, input.request, signal);
        }
        if (action === 'update') {
            keys(input, ['sessionId', 'id', 'expected', 'title', 'prompt', 'change', ...(version2 && modern ? ['active'] : [])]);
            if (!version2 || input.sessionId !== undefined)
                id(input.sessionId);
            id(input.id);
            if (!object(input.expected) || input.expected.id !== input.id)
                fail('invalid_request', '请刷新任务详情后再编辑。');
            content(input);
            if (modern) {
                await this.modernTask(service, input, signal);
                const patch = {};
                for (const key of ['title', 'prompt'])
                    if (own(input, key))
                        patch[key] = input[key];
                if (own(input, 'change')) {
                    if (!object(input.change))
                        fail('invalid_rule', '任务时间规则无效。');
                    patch.timing = scheduleTiming(input.change, version2);
                }
                if (own(input, 'active')) {
                    if (typeof input.active !== 'boolean')
                        fail('invalid_request', '任务状态无效。');
                    patch.active = input.active;
                }
                if (!Object.keys(patch).length)
                    fail('invalid_request', '请填写要修改的内容。');
                const result = await service.edit({ id: input.id, action: 'update', patch,
                    expectedUpdatedAt: this.expectedRevision(input.expected) }, undefined, signal);
                return result.code ? result : { record: result };
            }
            if (typeof service.update !== 'function')
                fail('operation_unavailable', '当前 DSH 不支持从此入口编辑任务。');
            this.same(service, signal);
            // Keep the exact observed native record for the native FIFO/CAS check.
            return service.update(input, signal);
        }
        if (action === 'delete') {
            keys(input, ['sessionId', 'id', ...(version2 && modern ? ['expected'] : [])]);
            if (!version2 || input.sessionId !== undefined)
                id(input.sessionId);
            id(input.id);
            if (modern) {
                const item = await this.modernTask(service, input, signal);
                return service.edit({ id: input.id, action: 'delete', expectedUpdatedAt: version2
                        ? this.expectedRevision(input.expected, input.id) : item.updatedAt ?? null }, undefined, signal);
            }
            if (typeof service.delete !== 'function')
                fail('operation_unavailable', '当前 DSH 不支持从此入口删除任务。');
            this.same(service, signal);
            return service.delete(input, signal);
        }
        fail('invalid_request', '不支持此操作。');
    }
    expectedRevision(expected, taskId) {
        if (!object(expected) || !own(expected, 'updatedAt') || expected.updatedAt !== null && typeof expected.updatedAt !== 'string') {
            fail('invalid_request', '请刷新任务详情后再操作。');
        }
        if (taskId !== undefined && expected.id !== taskId)
            fail('invalid_request', '任务快照不匹配，请刷新后再操作。');
        return expected.updatedAt;
    }
    async modernTask(service, input, signal) {
        const value = await service.view({ id: input.id });
        this.same(service, signal);
        if (!value || value.code === 'schedule_not_found')
            fail('schedule_not_found', '任务不存在，或已被删除。');
        const item = modernItems([value])[0];
        if (item.id !== input.id || input.sessionId !== undefined && !scheduleRelated(item, input.sessionId))
            fail('schedule_not_found', '任务不存在，或已被删除。');
        return item;
    }
}
const messages = {
    invalid_prompt: '请检查任务名称和内容。', invalid_selector: '请选择一种定时方式。',
    invalid_rule: '请检查任务时间规则。', invalid_time_zone: '请选择有效时区。',
    not_future: '运行时间必须晚于当前时间。', time_out_of_range: '运行时间超出支持范围。',
    frequency_too_high: '任务执行间隔过短。', schedule_not_found: '任务不存在，或已被删除。',
    schedule_ended: '任务已结束，不能继续编辑。', schedule_conflict: '任务已变化，请刷新后重新编辑。',
    'schedule/target-archived': '执行会话已归档，请先在电脑端恢复该会话。',
    subagent_session: '子智能体会话不能作为任务的执行位置。',
};
export function scheduledError(error) {
    if (error instanceof ScheduleAdapterError)
        return { code: error.code, message: error.message };
    if (object(error) && typeof error.code === 'string' && own(messages, error.code))
        return { code: error.code, message: messages[error.code] };
    return { code: 'schedule_unavailable', message: '暂时无法确认操作结果，请刷新核对；不要重复提交。' };
}
