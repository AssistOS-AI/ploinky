import { assertMutationAdmitted } from '../utils/runtime/mutationAdmission.mjs';

export const ROUTER_REQUEST_CALLER_CLASS = 'router-request';

export function assertRouterMutationAdmitted(operation) {
    assertMutationAdmitted({ operation, callerClass: ROUTER_REQUEST_CALLER_CLASS });
}

export function routerMutationRefusal(error) {
    if (error?.code === 'PLOINKY_WORKSPACE_MUTATION_RESERVED') {
        return { status: 409, code: 'operation_reserved', message: 'A workspace operation is reserved.' };
    }
    if (error?.code === 'PLOINKY_ADMISSION_LOCK_TIMEOUT' || error?.code === 'PLOINKY_ADMISSION_STATE_INVALID') {
        return { status: 503, code: 'admission_unavailable', message: 'Workspace mutation admission is busy. Retry.' };
    }
    return null;
}
