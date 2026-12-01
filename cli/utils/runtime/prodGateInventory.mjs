import fs from 'node:fs';
import path from 'node:path';
import { isCanaryRecord } from '../../sandbox/canaryRecord.mjs';
import { readAgentRegistrySnapshot } from '../agentRegistrySnapshot.js';
import { findAgent } from '../utils.js';
import { resolveWorkspaceDependencyGraph } from '../workspaceDependencyGraph.js';
import { getActiveProfile } from './profileService.js';
import { followWorkspaceProfile } from './profileFollow.mjs';

export function collectProdGateRoutes({
  registry = readAgentRegistrySnapshot(),
  graph = null,
  additionalNodes = [],
  staticAgentArg,
  workspaceProfile = getActiveProfile(),
  prod = false,
  strict = false,
} = {}) {
  const routes = [];
  for (const [key, record] of Object.entries(registry || {})) {
    if (key === '_config' || record?.type !== 'agent' || isCanaryRecord(record)) continue;
    const ref = record.repoName ? `${record.repoName}/${record.agentName}` : String(record.agentName || '');
    try {
      const { manifestPath } = findAgent(ref);
      if (prod) {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        followWorkspaceProfile(manifest, record.profile, workspaceProfile, { prod, agentRef: ref });
      }
      routes.push({ routeKey: String(record.alias || record.agentName || ''), agentDir: path.dirname(manifestPath) });
    } catch (error) {
      if (prod || strict) throw error;
    }
  }
  let resolvedGraph = graph;
  if (!resolvedGraph) {
    const retained = registry?._config?.static?.agent;
    const staticAgent = String(staticAgentArg || retained || '').trim();
    if (staticAgent) {
      try {
        resolvedGraph = resolveWorkspaceDependencyGraph({
          staticAgentRef: staticAgent, registry, workspaceProfile, prod, deferMissingDeclaredRepos: !strict,
          ...(strict ? {} : { onUnresolvedDependency: () => {} }),
        });
      } catch (error) {
        // A fresh start prepares its repositories after this inspection. Only
        // missing sources can be deferred; the admitted graph is checked again.
        const missing = error.code === 'PLOINKY_AGENT_SOURCE_MISSING';
        if (strict || (prod && (retained || !missing))) throw error;
      }
    }
  }
  const nodes = [...(resolvedGraph?.nodes?.values?.() || []), ...additionalNodes];
  for (const node of nodes) {
    if (strict && !node?.agentPath) throw new Error('Required graph source is unresolved');
    if (node?.agentPath) routes.push({ routeKey: String(node.alias || node.shortAgentName || ''), agentDir: node.agentPath });
  }
  return routes;
}
