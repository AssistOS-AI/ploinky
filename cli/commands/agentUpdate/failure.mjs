// Only stable diagnostic codes may enter the journal or a caller's result.
// Engine errors can contain argv, filenames, credentials or subprocess output.
export function updateFailureCode(error) {
    const code = error?.code || error?.message;
    return typeof code === 'string' && /^[a-z][a-z0-9_-]{0,127}$/iu.test(code) ? code : 'update_failed';
}
