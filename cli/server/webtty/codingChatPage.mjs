import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WEBCHAT_MODULE_PRELOADS } from '../handlers/webchat/modulePreload.js';

const root = new URL('../webchat/', import.meta.url);
export const CODING_CHAT_ASSETS = Object.fromEntries([
    ...WEBCHAT_MODULE_PRELOADS, 'codingChat.js', 'codingSessionConflict.js', 'codingFiles.js', 'codingSessionTitle.js', 'codingChatLink.js', 'codingModelPicker.js', 'codingModelStatus.js', 'codingUsage.js', 'autocompleteProviders/codingModels.js', 'webchat.css', 'conversation.css', 'logMarkdown.css',
].map(name => [`chat/${name}`, { path: fileURLToPath(new URL(name, root)),
    type: name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8' }]));

export async function renderCodingChatPage() {
    return (await fs.readFile(new URL('chat.html', root), 'utf8'))
        .replace(/<script>\s*window\.__WEBCHAT_ASSET_BASE__[\s\S]*?<\/script>/u, '')
        .replace('__ASSET_BASE__/index.js', '__ASSET_BASE__/codingChat.js')
        .replaceAll('__ASSET_BASE__', '/webtty/assets/chat')
        .replaceAll('__DISPLAY_NAME__', 'Coding session')
        .replaceAll('__BASE_PATH__', '/webtty/chat')
        .replaceAll('__RUNTIME__', 'native-coding')
        .replace(/__[A-Z_]+__/gu, '');
}
