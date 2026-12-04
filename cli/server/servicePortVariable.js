// The Watchdog and the Router receive PORT only to agree on the Router's fixed
// listen port. Once a process has read it, PORT must leave its environment:
// manifest env resolution falls back to process.env (resolveExplicitEnvSource
// in utils/security/secretVars.js), and every worker thread or child process
// these services start inherits it. An agent whose manifest declares PORT would
// otherwise be enabled, restarted or reinstalled from the Router with the
// Router's 8080 as its AgentServer port instead of its own default.

/** Removes PORT from `env` and returns the value it had, or undefined. */
export function releaseServicePortVariable(env = process.env) {
    if (!Object.prototype.hasOwnProperty.call(env, 'PORT')) return undefined;
    const value = env.PORT;
    delete env.PORT;
    return value;
}
