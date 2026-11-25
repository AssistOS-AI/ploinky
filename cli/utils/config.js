import fs from 'fs';
import path from 'path';
import { buildLocalSkillScope } from '../../ploinky-box/skillScope.mjs';
import {
    OuterWorkspaceConflictError,
    assertNotInsideOuterEditableCheckout,
} from '../../ploinky-box/outerWorkspaceGuard.mjs';
import { ensureAgentDataDirectory } from './runtime/agentDataPathPolicy.js';

// A root inside a checkout that an outer workspace registers is refused (a
// robot may have planted `.ploinky` there), never replaced by the outer one.
function selectWorkspaceRoot(root) {
    try {
        return assertNotInsideOuterEditableCheckout(root);
    } catch (error) {
        if (!(error instanceof OuterWorkspaceConflictError)) throw error;
        console.error(error.message);
        process.exit(1);
    }
}

function resolveWorkspaceRoot() {
    let cwd;
    const explicitRoot = String(process.env.PLOINKY_WORKSPACE_ROOT || '').trim();
    if (explicitRoot) {
        const normalizedExplicit = path.resolve(explicitRoot);
        let explicitIsDirectory = false;
        try { explicitIsDirectory = fs.statSync(normalizedExplicit).isDirectory(); } catch (_) {}
        if (explicitIsDirectory) return selectWorkspaceRoot(normalizedExplicit);
    }

    try {
        cwd = path.resolve(process.cwd());
    } catch (err) {
        if (err?.code === 'ENOENT') {
            console.error([
                'Ploinky could not determine the current directory because it no longer exists.',
                'Change into an existing directory and run the command again, for example:',
                '  cd ..',
                '  cd -P <workspace>',
            ].join('\n'));
            process.exit(1);
        }
        throw err;
    }

    let current = cwd;
    while (true) {
        let marker = false;
        try {
            marker = fs.statSync(path.join(current, '.ploinky')).isDirectory();
        } catch (_) {
            // Continue searching up the tree when missing or inaccessible.
        }
        if (marker) return selectWorkspaceRoot(current);

        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }

    return selectWorkspaceRoot(cwd);
}

export const PLOINKY_WORKSPACE_ROOT = resolveWorkspaceRoot();
if (!process.env.PLOINKY_WORKSPACE_ROOT) {
    process.env.PLOINKY_WORKSPACE_ROOT = PLOINKY_WORKSPACE_ROOT;
}

let launchCwd;
try {
    launchCwd = path.resolve(process.cwd());
} catch (_) {
    launchCwd = PLOINKY_WORKSPACE_ROOT;
}
export const PLOINKY_CWD = launchCwd;
export const PLOINKY_SKILL_SCOPE_ENV = buildLocalSkillScope(PLOINKY_WORKSPACE_ROOT, launchCwd);
if (!process.env.PLOINKY_CWD) {
    process.env.PLOINKY_CWD = PLOINKY_CWD;
}

export const PLOINKY_DIR = path.join(PLOINKY_WORKSPACE_ROOT, '.ploinky');
export const REPOS_DIR = path.join(PLOINKY_DIR, 'repos');
export const AGENTS_FILE = path.join(PLOINKY_DIR, 'agents.json');
// Controller-only state: agent runtimes mask `.ploinky/data` entirely.
export const CONTROLLER_STATE_DIR = path.join(PLOINKY_DIR, 'data');
export const SECRETS_FILE = path.join(CONTROLLER_STATE_DIR, '.secrets');
export const PROFILE_FILE = path.join(PLOINKY_DIR, 'profile');
// Workspace data root. Each agent owns `.data/agents/<instance>` (its /root);
// `.data/robots` and `.data/dpu-data` are separate top-level stores.
export const DATA_ROOT = path.join(PLOINKY_WORKSPACE_ROOT, '.data');
export const AGENTS_DATA_DIR = path.join(DATA_ROOT, 'agents');

export const CODE_DIR = path.join(PLOINKY_DIR, 'code');
export const SKILLS_DIR = path.join(PLOINKY_DIR, 'skills');
export const LOGS_DIR = path.join(PLOINKY_DIR, 'logs');
export const SHARED_DIR = path.join(AGENTS_DATA_DIR, 'shared');
export const RUNNING_DIR = path.join(PLOINKY_DIR, 'running');
export const ROUTING_FILE = path.join(PLOINKY_DIR, 'routing.json');
export const SERVERS_CONFIG_FILE = path.join(PLOINKY_DIR, 'servers.json');
export const DEPS_DIR = path.join(PLOINKY_DIR, 'deps');
export const HISTORY_FILE = path.join(PLOINKY_DIR, 'ploinky_history');
export const TEMPLATES_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), '../../templates');
export const GLOBAL_DEPS_PATH = path.join(path.dirname(new URL(import.meta.url).pathname), '../../globalDeps');

let DEBUG_MODE = process.env.PLOINKY_DEBUG === '1';

export function shouldLogPloinkyDirectory(env = process.env) {
    const hasHistory = String(env.PLOINKY_WEBCHAT_HAS_HISTORY || '').trim();
    return hasHistory !== '0' && hasHistory !== '1';
}

export function logPloinkyDirectory() {
    if (!shouldLogPloinkyDirectory()) return;
    console.error(`[ploinky] using .ploinky: ${path.resolve(PLOINKY_DIR)}`);
}

export function setDebugMode(enabled) {
    DEBUG_MODE = Boolean(enabled);
}

export function isDebugMode() {
    return DEBUG_MODE;
}

export function initEnvironment() {
    if (!fs.existsSync(PLOINKY_DIR)) {
        console.log(`Initializing Ploinky environment in ${path.resolve(PLOINKY_DIR)}...`);
        fs.mkdirSync(PLOINKY_DIR, { recursive: true, mode: 0o755 });
    }

    const requiredDirs = [
        REPOS_DIR,
        CODE_DIR,
        SKILLS_DIR,
        LOGS_DIR,
        RUNNING_DIR,
    ];
    for (const dir of requiredDirs) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }
    ensureAgentDataDirectory(SHARED_DIR, { workspaceRoot: PLOINKY_WORKSPACE_ROOT });

    if (!fs.existsSync(HISTORY_FILE)) {
        fs.writeFileSync(HISTORY_FILE, '');
    }
}
