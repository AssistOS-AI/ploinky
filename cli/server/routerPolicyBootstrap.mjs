import { withWorkspaceMutationLease } from '../utils/runtime/maintenanceLocks.js';
import { carrierFromEnvironment } from '../utils/runtime/mutationAdmission.mjs';

export function takeRouterBootstrapAuthority(env = process.env) {
    const carrier = carrierFromEnvironment(env);
    const hostToken = env.PLOINKY_HOST_MUTATION_TOKEN ?? null;
    delete env.PLOINKY_RESERVATION_ID;
    delete env.PLOINKY_RESERVATION_TOKEN_FILE;
    delete env.PLOINKY_HOST_MUTATION_TOKEN;
    return { carrier, hostToken };
}

export async function bootstrapRouterPolicy({ toolPolicy, loadRoutes, authority = takeRouterBootstrapAuthority() }) {
    // The start CLI waits for the listener while holding its workspace lease.
    // Read the completed graph after that lease drains, using only the
    // authority captured for this boot.
    const bootstrap = () => toolPolicy.bootstrap(loadRoutes());
    try {
        return await withWorkspaceMutationLease({ operation: 'policy-bootstrap', ...authority }, bootstrap);
    } catch (error) {
        if (!authority.carrier || error?.code !== 'PLOINKY_WORKSPACE_MUTATION_RESERVED'
            || error.reason !== 'reserved' || error.reservationId !== null) throw error;
        return withWorkspaceMutationLease({ operation: 'policy-bootstrap', carrier: null, hostToken: null }, bootstrap);
    }
}
