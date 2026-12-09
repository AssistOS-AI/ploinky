import { resolveWorkspaceDirectory } from '../../../core-services/webtty/cwd.mjs';
import { codingSessionDeclaration } from '../../utils/codingSessionProviders.mjs';
import { handleWebchatUploadPost } from '../handlers/webchat/uploads.js';
import { listWorkspaceSuggestionsAsync, sanitizeSuggestionQuery } from '../handlers/webchat/workspaceSuggestions.js';
import { UploadAdmissionError, UPLOAD_ROUTE_POLICIES } from '../handlers/uploadAdmission.js';

export async function codingChatFiles({ manager, req, res, routePlan, url, id, operation }) {
    const authorize = async () => {
        const session = await manager.authorize(req, routePlan, id, operation === 'uploads' ? 'input' : 'watch');
        if (!session || !/^[A-Za-z0-9_-]+\.default\.[A-Za-z0-9_-]+\.p-[a-f0-9-]{36}$/u.test(session.profile?.id || '')
            || !codingSessionDeclaration(routePlan.snapshot.manifests?.[session.profile.provider], session.profile.provider)) {
            throw new UploadAdmissionError(403, 'coding_session_unavailable');
        }
        if (!routePlan.lease.isCurrent() || routePlan.lease.commit() !== true) throw new UploadAdmissionError(409, 'edge_generation_changed');
        return session;
    };
    const session = await authorize();
    const directory = resolveWorkspaceDirectory(session.cwdRelative, { workspaceRoot: manager.workspaceRoot });
    if (operation === 'uploads') {
        // The authenticated session determines the destination; clients cannot choose another cwd.
        if (url.search || req.headers['x-destination-path'] || req.headers['x-overwrite']) {
            throw new UploadAdmissionError(400, 'invalid_upload_destination');
        }
        return handleWebchatUploadPost(req, res, url, {
            workspaceRoot: directory.workspaceRealPath, cwd: directory.absolutePath, uploadRoot: directory.absolutePath,
            authorize: async () => {
                const current = await authorize();
                const resolved = resolveWorkspaceDirectory(current.cwdRelative, { workspaceRoot: manager.workspaceRoot });
                if (current !== session || resolved.absolutePath !== directory.absolutePath) throw new UploadAdmissionError(409, 'coding_session_changed');
            },
        }, { policy: UPLOAD_ROUTE_POLICIES.workspace });
    }
    if ([...url.searchParams.keys()].some(key => key !== 'query') || url.searchParams.getAll('query').length > 1) {
        throw new UploadAdmissionError(400, 'invalid_query');
    }
    const query = sanitizeSuggestionQuery(url.searchParams.get('query') || '');
    if (!query) throw new UploadAdmissionError(400, 'invalid_query');
    const result = await listWorkspaceSuggestionsAsync({ workspaceRoot: directory.absolutePath, base: directory.absolutePath,
        folder: query.folder, leaf: query.leaf, limit: 30 });
    await authorize();
    res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
}
