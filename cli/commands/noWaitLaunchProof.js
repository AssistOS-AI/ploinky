import { sameNoWaitImmutableIdentity } from './noWaitWorkerArgs.js';

const VERIFY_LAUNCH = 'verify-no-wait-launch';
const LAUNCH_VERDICT = 'no-wait-launch-verdict';
const DEFAULT_TIMEOUT_MS = 120_000;

function unavailable() {
    const error = new Error('No-wait launch could not obtain its source verification');
    error.code = 'launch_proof_unavailable';
    return error;
}

// An IPC channel belongs to the one child process and staged launch tuple
// that created it. Neither side sends source bytes or reservation material.
export function observeNoWaitLaunchProof(child, identity, verify) {
    let failure = unavailable();
    child.once('message', (message) => {
        if (message?.type !== VERIFY_LAUNCH || !sameNoWaitImmutableIdentity(message.identity, identity)) {
            if (child.connected) child.disconnect();
            return;
        }
        void Promise.resolve().then(verify).then(
            () => respond(true),
            (error) => { failure = error; return respond(false); },
        );
        function respond(ok) {
            return new Promise(resolve => {
                if (!child.connected) return resolve();
                try {
                    child.send({ type: LAUNCH_VERDICT, ok }, error => {
                        if (!error && ok) failure = null;
                        if (child.connected) child.disconnect();
                        resolve();
                    });
                } catch {
                    resolve();
                }
            });
        }
    });
    return {
        assertVerified() { if (failure) throw failure; },
        close() { if (child.connected) child.disconnect(); },
    };
}

export function verifyNoWaitLaunchWithParent(identity, { channel = process, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (!channel.connected || typeof channel.send !== 'function') return Promise.reject(unavailable());
    return new Promise((resolve, reject) => {
        const finish = (error) => {
            clearTimeout(timer);
            channel.removeListener('message', verdict);
            channel.removeListener('disconnect', disconnect);
            if (error) reject(error);
            else resolve();
        };
        const disconnect = () => finish(unavailable());
        const verdict = message => finish(message?.type === LAUNCH_VERDICT && message.ok === true ? null : unavailable());
        const timer = setTimeout(disconnect, timeoutMs);
        channel.once('message', verdict);
        channel.once('disconnect', disconnect);
        try {
            channel.send({ type: VERIFY_LAUNCH, identity }, error => { if (error) finish(unavailable()); });
        } catch {
            finish(unavailable());
        }
    });
}
