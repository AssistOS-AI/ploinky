export async function editCodingTimer({ menu, client, directory, id, robot, codingAgent }) {
    const target = robot ? { id, robot, codingAgent } : { id };
    const request = (action, extra = {}) => client.json('POST', '/webtty/coding-sessions', { action, dir: directory, ...target, ...extra });
    const { timer, defaults } = await request('get-timer');
    let draft = { enabled: timer.enabled, intervalMinutes: timer.intervalMinutes, prompt: timer.prompt };
    let status = timer.reason || (timer.responseDeadline ? `Waiting for a response until ${new Date(timer.responseDeadline).toLocaleTimeString()}` : '');
    while (true) {
        const view = { title: ['Session timer', 'YES closes the session and its child processes. Response deadline: 10 minutes.'], status,
            items: [
                { label: `Timer enabled: ${draft.enabled ? 'yes' : 'no'}` },
                { label: `Interval: ${draft.intervalMinutes} minutes` },
                { label: `Prompt: ${draft.prompt}` },
                { label: 'Restore defaults' }, { label: 'Save' },
            ], help: '↑/↓ select · Enter edit/save · Backspace or q cancel' };
        const choice = await menu.select(view);
        if (choice.action !== 'enter') return false;
        status = '';
        if (choice.index === 0) draft.enabled = !draft.enabled;
        if (choice.index === 1) {
            const input = await menu.text(view, 'Interval, e.g. 45m or 2h', `${draft.intervalMinutes}m`);
            if (input === null) continue;
            const match = input.trim().match(/^(\d+(?:\.\d+)?)\s*(m|h)?$/iu);
            const minutes = match ? Number(match[1]) * (match[2]?.toLowerCase() === 'h' ? 60 : 1) : NaN;
            if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) status = 'Use a whole number of minutes between 1 and 10080.';
            else draft.intervalMinutes = minutes;
        }
        if (choice.index === 2) {
            const input = await menu.text(view, 'Custom prompt (empty restores default)', draft.prompt, 8000);
            if (input !== null) draft.prompt = input.trim() || defaults.prompt;
        }
        if (choice.index === 3) draft = { ...defaults };
        if (choice.index === 4) { await request('set-timer', { timer: draft }); return true; }
    }
}
