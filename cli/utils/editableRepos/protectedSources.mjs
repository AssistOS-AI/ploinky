import { readEditableRegistry, registeredRepositoryFor } from './registry.mjs';

// M0c. Code that Ploinky runs with its own authority (host lifecycle hooks, the
// SSO provider module) must never come from a registered checkout that robots
// may edit. The decision is made by registry identity, never by a live origin
// or a name: `registeredRepositoryFor` matches by dev:ino, so symlinks, `..`
// spellings, differently cased spellings and gitfiles that lead into the
// checkout all resolve to it.
export const EDITABLE_HOST_HOOK_CODE = 'editable-source-host-hook-refused';
export const EDITABLE_SSO_PROVIDER_CODE = 'editable-source-sso-provider-refused';

function refusal(code, message) {
    const error = new Error(`${code}: ${message}`);
    error.code = code;
    return error;
}

/**
 * True when the registry has at least one `robotEditable` entry. Callers that
 * would otherwise resolve agents or repositories first (which can read Git
 * metadata) return before that work when this is false, so a workspace with no
 * registry behaves, and spawns, exactly as before. An invalid registry throws.
 */
export function hasEditableSources(options = {}) {
    return readEditableRegistry(options).some(entry => entry.robotEditable);
}

/**
 * The `robotEditable` registry entry that any of `locations` is, lies inside, or
 * reaches through a gitfile, or null. Only `robotEditable` entries are
 * candidates, so a controller-only entry never masks an editable one. An
 * unreadable or invalid registry throws (fail closed); an absent registry file
 * is "no entries" and costs one failed read, with no Git process.
 */
export function editableSourceFor(locations, options = {}) {
    const editable = readEditableRegistry(options).filter(entry => entry.robotEditable);
    if (!editable.length) return null;
    const scoped = { ...options, entries: editable };
    for (const location of locations) {
        if (!location) continue;
        const entry = registeredRepositoryFor(location, scoped);
        if (entry) return entry;
    }
    return null;
}

/**
 * Throws `EDITABLE_HOST_HOOK_CODE` when a manifest-declared host hook would run
 * from a `robotEditable` source. `agentPath` and `manifestDir` are the agent
 * directories the hook text came from and is run for; `script` is the script
 * file the hook names (omit it for an inline command). Link-install checkouts
 * registered `robotEditable:true` are refused like any other editable source.
 */
export function assertHostHookSource({ hook, agent = null, agentPath = null, manifestDir = null, script = null },
    options = {}) {
    const entry = editableSourceFor([agentPath, manifestDir, script], options);
    if (!entry) return;
    const owner = agent ? ` of ${agent}` : '';
    throw refusal(EDITABLE_HOST_HOOK_CODE,
        `${hook} host hook${owner} comes from registered editable repository '${entry.name}'; it is not run`);
}

/**
 * Throws `EDITABLE_SSO_PROVIDER_CODE` when the SSO provider agent directory, or
 * the module file it would be loaded from, is in a `robotEditable` source.
 * Callers run it before the module is imported.
 */
export function assertSsoProviderSource({ provider, agentDir, entryPath }, options = {}) {
    const entry = editableSourceFor([agentDir, entryPath], options);
    if (!entry) return;
    throw refusal(EDITABLE_SSO_PROVIDER_CODE,
        `SSO provider '${provider}' comes from registered editable repository '${entry.name}'; `
        + 'its code is not loaded');
}
