export async function showCodingInterfaceConflict(menu, error) {
    if (error?.body?.error !== 'CODING_SESSIONS_INTERFACE_CONFLICT') return false;
    await menu.select({ title: ['Conversation already open in WebChat', '',
        'Stop it from WebChat or Explorer → Live Sessions,',
        'then return here and open it in Terminal.', '',
        'Closing the browser tab does not stop the session.'],
        items: [{ label: 'Back to coding sessions' }], help: 'Enter to return' });
    return true;
}
