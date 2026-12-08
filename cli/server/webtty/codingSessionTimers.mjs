import { codingSessionDeclaration } from '../../utils/codingSessionProviders.mjs';
import { createCodingSessionTimer, createSubmissionDetector, timerSettings } from '../../utils/codingSessionTimer.mjs';
import { CodingTimerStore, timerKey } from './codingTimerStore.mjs';
import { executeWorkerControlOperation, pauseAfterInterrupt } from '../../utils/workerControlRelay.mjs';
import { prepareTimerObservation } from './codingTimerObservation.mjs';
import { savedSessionMatchesLive } from './codingSessionMetadata.mjs';

export class CodingSessionTimers {
    constructor(manager, { interruptPause = pauseAfterInterrupt, observe = prepareTimerObservation } = {}) {
        this.manager = manager; this.records = new Map(); this.store = new CodingTimerStore(manager.workspaceRoot); this.interruptPause = interruptPause;
        this.observe = observe;
    }
    key(session, nativeId = null) {
        const [robot, , agent, conversation = ''] = session.profile.id.split('.');
        const native = nativeId || (/^[rn]-/u.test(conversation) ? conversation.slice(2) : null);
        return timerKey(session.profile.provider, session.cwdRelative, robot, agent, native || session.codingSessionId || session.id);
    }
    register(session, req, routePlan) {
        if (!session?.profile || session.profile.id.split('.').length < 3
            || !codingSessionDeclaration(routePlan.snapshot.manifests?.[session.profile.provider], session.profile.provider)) return null;
        if (this.records.has(session.id)) return this.records.get(session.id);
        const key = this.key(session);
        const saved = this.store.get(key);
        const identity = { user: Object.fromEntries(['id', 'username', 'name', 'email', 'roles', 'capabilities']
            .filter(name => Object.hasOwn(req.user, name)).map(name => [name, structuredClone(req.user[name])])),
            authMode: req.authMode, authChannel: req.authChannel };
        const record = { key, session, identity, routePlan, targets: [session], nativeId: null, baseline: null, ambiguous: false };
        const sameGroup = other => other.session.profile.provider === session.profile.provider
            && other.session.cwdRelative === session.cwdRelative
            && other.session.profile.id.split('.').slice(0, 3).join('.') === session.profile.id.split('.').slice(0, 3).join('.');
        for (const other of this.records.values()) if (sameGroup(other)) { record.ambiguous = true; other.ambiguous = true; }
        record.timer = this.makeTimer(record, saved?.settings);
        record.submission = createSubmissionDetector(() => record.timer.reset());
        this.records.set(session.id, record);
        session.codingTimer = record.timer;
        this.manager.retainDetachedForSupervision(session);
        session.closePolicy = 'keep';
        record.timer.start();
        return record;
    }
    makeTimer(record, settings) {
        return createCodingSessionTimer({ settings, now: this.manager.now,
            send: async (prompt, current, { interrupt, beforePrompt, onAnswer, onError }) => {
                const { session, routePlan } = record;
                let observation;
                const input = async (data, beforeWrite) => {
                    if (!current()) return;
                    if (!routePlan.lease.isCurrent() || routePlan.lease.commit() !== true || session.closed || session.closing
                        || this.manager.sessions.get(session.id) !== session) throw new Error('Timer session is no longer available');
                    beforeWrite?.();
                    await this.manager.input(session, data);
                };
                if (!current()) return;
                if (interrupt) {
                    observation = await this.observe(this.manager, record, prompt, current, onAnswer, onError);
                    if (!current()) { observation.stop(); return; }
                    record.observation = observation;
                    const result = await executeWorkerControlOperation({ operation: 'worker_interrupt', arguments: {},
                        deadline: record.timer.snapshot().responseDeadline }, {
                        now: this.manager.now, session: { worker: { terminalId: session.id, interruptInput: session.codingInterruptInput } },
                        client: { json: async (method, url, body) => {
                            if (method !== 'POST' || url !== `/webtty/sessions/${encodeURIComponent(session.id)}/input`) throw new Error('Invalid timer control target');
                            await input(body.data);
                        } },
                    });
                    if (result.error) throw new Error(result.error);
                    if (!current()) return;
                    await this.interruptPause();
                }
                await input(`\u001b[200~${prompt}\u001b[201~\r`, beforePrompt);
                observation?.start();
            },
            close: async reason => {
                if (record.pairId) this.manager.supervisedPairs.stop(record.pairId);
                const results = await Promise.allSettled(record.targets.map(session => this.manager.closeSession(session, reason)));
                await this.remember(record).catch(() => {});
                return results.every((result, index) => result.status === 'fulfilled'
                    && record.targets[index].tombstone?.closure === 'proven');
            },
            onChange: snapshot => {
                if (snapshot.state !== 'checking') { record.observation?.stop(); record.observation = null; }
                record.lastSnapshot = snapshot;
                for (const target of record.targets) if (target.tombstone) target.tombstone.row.timer = snapshot;
                // Persistence errors must not strand a timer or turn a successful close into an unhandled rejection.
                try { this.store.put(record.key, { settings: timerSettings({ enabled: snapshot.enabled,
                    intervalMinutes: snapshot.intervalMinutes, prompt: snapshot.prompt }), state: snapshot.state, reason: snapshot.reason, directory: record.session.cwdRelative,
                    provider: record.session.profile.provider, sessionId: record.session.id, pairId: record.pairId || null }); }
                catch { record.persistenceError = 'Timer state could not be saved'; }
            },
        });
    }
    async launched(session, launched) {
        session.codingNativeSessionId = launched.nativeSessionId || null;
        const record = this.records.get(session.id);
        if (!record) return;
        session.codingInterruptInput = launched.interruptInput === '\u001b' ? launched.interruptInput : null;
        record.nativeId = launched.nativeSessionId || null;
        record.baseline = Array.isArray(launched.historyBefore) ? launched.historyBefore : null;
        if (record.nativeId) this.bind(record, record.nativeId);
        else if (session.profile.id.split('.')[3]?.startsWith('p-')) {
            const index = await this.manager.homeProfiles.callCodingSession({ req: record.identity, routePlan: record.routePlan,
                providerName: session.profile.provider, operation: 'index', body: { directory: session.cwdRelative } }).catch(() => null);
            const saved = index?.sessions?.find(entry => savedSessionMatchesLive(entry, { profileId: session.profile.id }));
            if (saved) {
                this.manager.codingMetadata?.bind(session, saved.id);
                session.codingSessionId = saved.id;
                this.bindSettings(record, saved.id);
            }
        }
    }
    bind(record, nativeId, restore = true) {
        record.session.codingNativeSessionId = nativeId;
        this.manager.codingMetadata?.bind(record.session, nativeId);
        if (record.pairId) { record.nativeId = nativeId; return; }
        record.nativeId = nativeId;
        this.bindSettings(record, nativeId, restore);
    }
    bindSettings(record, id, restore = true) {
        const key = this.key(record.session, id);
        if (key === record.key) return;
        const saved = this.store.get(key);
        record.key = key;
        if (saved && restore) record.timer.configure(saved.settings);
        else this.store.put(key, { settings: timerSettings(this.settingsOf(record)) });
    }
    settingsOf(record) { const { enabled, intervalMinutes, prompt } = record.timer.snapshot(); return { enabled, intervalMinutes, prompt }; }
    async remember(record) {
        if (record.pairId || record.nativeId) return;
        if (record.session.codingSessionId) {
            const [robot, , codingAgent] = record.session.profile.id.split('.');
            const call = (operation, body) => this.manager.homeProfiles.callCodingSession({ req: record.identity,
                routePlan: record.routePlan, providerName: record.session.profile.provider, operation, body });
            await call('sync-history', { robot, codingAgent, directory: record.session.cwdRelative });
            const index = await call('index', { directory: record.session.cwdRelative });
            const saved = index.sessions?.find(entry => savedSessionMatchesLive(entry, { profileId: record.session.profile.id }));
            if (saved && saved.nativePending === false && !record.nativeId) this.bind(record, saved.id, false);
            return;
        }
        if (record.ambiguous || !record.baseline) return;
        const expectedKey = record.key;
        const [robot, , codingAgent] = record.session.profile.id.split('.');
        const history = await this.manager.homeProfiles.callCodingSession({ req: record.identity, routePlan: record.routePlan,
            providerName: record.session.profile.provider, operation: 'history',
            body: { robot, codingAgent, directory: record.session.cwdRelative } });
        if (record.key !== expectedKey || record.pairId || record.ambiguous) return;
        const candidates = (history.sessions || []).filter(entry => !record.baseline.includes(entry.id));
        if (candidates.length === 1) this.bind(record, candidates[0].id, false);
    }
    pair(pair) {
        const worker = this.records.get(pair.worker.id);
        if (!worker) return;
        const supervisor = this.records.get(pair.supervisor.id);
        if (supervisor) { supervisor.timer.stop(); this.records.delete(pair.supervisor.id); }
        worker.timer.stop();
        worker.pairId = pair.id; worker.targets = [pair.worker, pair.supervisor];
        worker.key = timerKey('pair', pair.id);
        worker.timer = this.makeTimer(worker, this.store.get(worker.key)?.settings);
        pair.worker.codingTimer = worker.timer;
        pair.supervisor.codingTimer = worker.timer;
        worker.timer.start();
    }
    unpair(pair) {
        const record = this.records.get(pair.worker.id);
        if (!record || record.pairId !== pair.id) return;
        const settings = this.settingsOf(record);
        record.timer.stop(); this.records.delete(record.session.id);
        for (const session of record.targets) {
            if (session.closed || session.closing || this.manager.sessions.get(session.id) !== session) continue;
            const next = { ...record, key: this.key(session), session, targets: [session], pairId: null, baseline: null, nativeId: null };
            next.timer = this.makeTimer(next, settings);
            next.submission = createSubmissionDetector(() => next.timer.reset());
            this.records.set(session.id, next); session.codingTimer = next.timer; next.timer.start();
        }
    }
    record(session) { if (!session) return null; return this.records.get(session.id) || [...this.records.values()].find(record => record.targets.includes(session)); }
    userInput(session, data) { const record = this.records.get(session.id); if (record && !record.pairId) record.submission(data); }
    sent(session) { this.record(session)?.timer.reset(); }
    output() { /* Terminal output is for display; native adapters supply timer answers. */ }
    async configure(session, value) {
        const record = this.record(session);
        if (!record) throw new Error('This session has no coding timer');
        const settings = timerSettings(value);
        this.store.put(record.key, { settings });
        record.timer.configure(settings);
        await this.remember(record).catch(() => {});
        return this.snapshot(session);
    }
    snapshot(session) {
        const record = this.record(session);
        return record ? { ...record.timer.snapshot(), ...(record.persistenceError ? { error: record.persistenceError } : {}) } : session?.codingTimer?.snapshot();
    }
    ended(session, reason = 'requested') {
        const record = this.record(session);
        if (!record) return;
        if (record.timer.snapshot().state === 'checking' && reason !== 'requested') {
            this.records.delete(record.session.id);
            // Let closeSession publish its in-flight promise before closing the pair through that same path.
            queueMicrotask(() => record.timer.fail('timer_agent_error'));
            return;
        }
        if (record.timer.snapshot().state === 'closing') {
            this.records.delete(record.session.id);
        } else if (record.pairId) {
            const pair = this.manager.supervisedPairs.pairs.get(record.pairId);
            if (pair) this.unpair(pair);
            this.manager.supervisedPairs.stop(record.pairId);
            record.timer.stop();
            this.records.delete(session.id);
        } else {
            record.timer.stop(); this.records.delete(record.session.id);
        }
        void this.remember(record).catch(() => {});
    }
    close() { for (const record of this.records.values()) record.timer.stop(); this.records.clear(); }
}
