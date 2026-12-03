import { randomUUID } from 'node:crypto';

export const isMarketplaceOperationId = value => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);

// Receipts observe the existing lifecycle promise; they do not own or cancel it.
export function createMarketplaceActivationOperations({ now = Date.now, maxPending = 16, maxTerminal = 64, ttlMs = 600_000 } = {}) {
    const records = new Map();
    const prune = () => {
        const terminal = [];
        for (const [id, record] of records) {
            if (record.operation.state === 'pending') continue;
            if (now() - record.completedAt >= ttlMs) records.delete(id);
            else terminal.push(id);
        }
        while (terminal.length > maxTerminal) records.delete(terminal.shift());
    };
    const findPending = ({ scope, action, agentRef, mode, alias }) => [...records.values()].find(record => (
        record.operation.state === 'pending' && record.scope === scope && record.operation.action === action
        && record.operation.agentRef === agentRef && (record.operation.mode || '') === mode
        && (record.operation.alias || '') === alias));
    return {
        // The caller's own pending operation of this action and target, if any.
        pending({ scope, action = 'enable_agent', agentRef, mode = '', alias = '' }) {
            prune();
            const record = findPending({ scope, action, agentRef, mode, alias });
            return record ? structuredClone(record.operation) : null;
        },
        read(id, scope) {
            prune();
            const record = records.get(id);
            return record?.scope === scope ? structuredClone(record.operation) : null;
        },
        start(request) {
            return create(request)?.operation || null;
        },
        // Like `start`, but says whether the operation was created by this call
        // (`created: true`, its `run` will execute) or is the caller's own
        // pending one (`created: false`, `run` is never called). Null when full.
        create(request) {
            return create(request);
        },
    };
    function create({ scope, action = 'enable_agent', agentRef, mode = '', alias = '', run, failure }) {
        prune();
        const existing = findPending({ scope, action, agentRef, mode, alias });
        if (existing) return { created: false, operation: structuredClone(existing.operation) };
        const pending = [...records.values()].filter(record => record.operation.state === 'pending').length;
        if (pending >= maxPending) return null;
        // An enable names its mode; a restart or reinstall names its instance.
        const operation = { id: randomUUID(), action, agentRef,
            ...(action === 'enable_agent' ? { mode } : { alias }), state: 'pending' };
        const record = { scope, operation };
        records.set(operation.id, record);
        const settle = (state, error) => {
            operation.state = state;
            if (error) operation.error = failure(error);
            record.completedAt = now();
            prune();
        };
        // Attach both handlers immediately, including for a synchronous throw.
        Promise.resolve().then(run).then(() => settle('succeeded'), error => settle('failed', error));
        return { created: true, operation: structuredClone(operation) };
    }
}
