import { requestMarketplace } from './AgentMcpClient.mjs';

const AGENTS_RESOURCE = 'agents';
const START_TIMEOUT_MS = 30000;

export const AGENT_LIFECYCLE_READ_TOOL = 'marketplace.read';
export const AGENT_LIFECYCLE_TOOLS = Object.freeze({
    restart_agent: 'marketplace.restart_agent',
    reinstall_agent: 'marketplace.reinstall_agent',
});

function definedQuery(entries) {
    return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined && value !== null));
}

export function createAgentLifecycleClient({ descriptor, request = requestMarketplace } = {}) {
    const read = (query) => request('GET', null, descriptor, AGENTS_RESOURCE, {
        query: definedQuery(query),
        tool: AGENT_LIFECYCLE_READ_TOOL,
        rawResponse: true,
    });
    // A request without its required query would be the full Marketplace listing,
    // so it is refused before anything is signed or sent.
    const refuse = (message) => Promise.reject(new Error(`AgentLifecycleClient: ${message}`));
    const nonEmpty = (value) => typeof value === 'string' && value.length > 0;
    return Object.freeze({
        scope({ workingFolder } = {}) {
            if (!nonEmpty(workingFolder)) return refuse('scope needs a non-empty workingFolder');
            return read({ workingFolder });
        },
        start({ action, agentRef, alias, workingFolder, session, actor } = {}) {
            if (!Object.hasOwn(AGENT_LIFECYCLE_TOOLS, action)) {
                return refuse('action must be restart_agent or reinstall_agent');
            }
            return request('POST', { action, agentRef, alias, workingFolder, session, actor }, descriptor, AGENTS_RESOURCE, {
                tool: AGENT_LIFECYCLE_TOOLS[action],
                timeoutMs: START_TIMEOUT_MS,
                rawResponse: true,
            });
        },
        read({ operation, session } = {}) {
            if (!nonEmpty(operation) || !nonEmpty(session)) return refuse('read needs a non-empty operation and session');
            return read({ operation, session });
        },
    });
}
