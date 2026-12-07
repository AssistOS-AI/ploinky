export async function chooseSessionOption(menu, label, { running = false, archived = false, pair = false } = {}) {
    const items = archived ? [{ label: 'Restore', action: 'restore' }] : [
        ...(running ? [{ label: 'Kill', action: 'kill' }] : []),
        { label: 'Configure timer', action: 'timer' },
        { label: 'Archive', action: 'archive' },
        ...(pair ? [{ label: 'Delete configuration', action: 'delete' }] : []),
    ];
    const choice = await menu.select({ title: ['Session options', label], items,
        help: '↑/↓ select · Enter choose · Backspace cancel · q quit' });
    return choice.action === 'enter' ? items[choice.index].action : choice.action;
}
