import { InMemoryPolicyStateStore } from './InMemoryPolicyStateStore.js';
import { McpToolPolicy, appendToolDefaults } from './McpToolPolicy.js';
import { PolicyStateRepository } from './PolicyStateRepository.js';

/**
 * The MCP tool defaults of the routes that a lifecycle publishes with its
 * runtime (DS016): one `routeKey` and `route`, or a `routes` map. Reads each
 * route's `mcp-config.json` (its `hostPath`) and appends a default entry for
 * each tool that has no entry in `document`. Returns `{ document, added }`, or
 * `null` when every valid tool already has an entry, so a caller changes
 * nothing then. Existing entries are never changed and tools with invalid tags
 * stay without one (deny by default). A corrupt `document` throws instead of
 * being replaced.
 */
export function seedRouteToolPolicy({ document, routeKey, route, routes = { [routeKey]: route }, actor }) {
    const defaults = new McpToolPolicy({ repository: null }).collectDefaults(routes);
    if (!defaults.length) return null;
    let added = [];
    const repository = new PolicyStateRepository({ store: new InMemoryPolicyStateStore({ document }) });
    const next = repository.mutate((state) => {
        added = appendToolDefaults(state, defaults, { actor });
        return state;
    });
    return added.length ? { document: next, added } : null;
}

export default seedRouteToolPolicy;
