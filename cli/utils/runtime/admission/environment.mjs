// Only trusted controller processes receive mutation admission authority.
export const MUTATION_AUTHORITY_ENV_NAMES = Object.freeze([
    'PLOINKY_HOST_MUTATION_TOKEN', 'PLOINKY_RESERVATION_ID', 'PLOINKY_RESERVATION_TOKEN_FILE', 'PLOINKY_WORKFLOW_ROLE',
]);
