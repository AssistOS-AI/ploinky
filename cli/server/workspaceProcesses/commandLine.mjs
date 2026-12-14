import crypto from 'node:crypto';

import { cutUtf8, maskArguments, maskText } from './commandMasking.mjs';
import { baseName, pickScript } from './scriptRule.mjs';

// Turns one raw command line into what may leave the Router: the masked, cut projection, the signals computed from
// the raw text, a digest, and the script choice. The raw text is never returned and never kept.

export const MAX_RAW_COMMAND_BYTES = 256 * 1024;

const URI_SCHEME = /\b([a-z][a-z0-9+.-]{1,31}):\/\//gi;
const PIPE_TO_SHELL = /\|\s{0,8}(?:[^\s|;&]{0,200}\/)?(?:sudo\s{1,8}(?:-\S{1,20}\s{1,8}){0,4})?(?:sh|bash|dash|zsh|ash|ksh)\b/i;
const DOWNLOAD_TOOL = /(?:^|[\s/;|&(`'"])(?:curl|wget|aria2c?|tftp|lwp-download|ftpget)(?=$|[\s;|&)`'"])/i;
const BASE64_DECODE = [
    /\bbase64\s{1,8}(?:-\w{0,8}[dD]\w{0,8}|--decode)\b/i,
    /\bb64decode\b/i,
    /\batob\s*\(/i,
    /\bopenssl\s{1,8}(?:enc|base64)\b[^|;&]{0,300}\s-d\b/i,
    /Buffer\.from\([^)]{0,300}['"]base64['"]/i,
];
const DEV_TCP = /\/dev\/(?:tcp|udp)\//i;
const LISTENER_TOOLS = new Set(['nc', 'ncat', 'netcat']);
const LISTENER_OPTION = /^(?:-[a-zA-Z]{0,8}e|--exec|--sh-exec|-c)$/;
const SOCAT_PROGRAM_ADDRESS = /(?:^|,)(?:exec|system):/i;
const COMMAND_SEPARATORS = new Set([';', '|', '&']);
const LEADING_PUNCTUATION = new Set([';', '|', '&', '(', '`', "'", '"']);
const TRAILING_PUNCTUATION = new Set([';', '|', '&', ')', '`', "'", '"']);

// The word without the punctuation that shell text puts around it. Index loops, not a pattern: a pattern that strips a run of
// punctuation from the end of a word retries from every position of a long run and is quadratic.
function bareWord(word) {
    let start = 0;
    let end = word.length;
    while (start < end && LEADING_PUNCTUATION.has(word[start])) start += 1;
    while (end > start && TRAILING_PUNCTUATION.has(word[end - 1])) end -= 1;
    return start === 0 && end === word.length ? word : word.slice(start, end);
}

// A listener that runs a program (`nc -e`, `socat ... exec:`), found by walking the words of the raw text: after a
// listener tool the words up to the next command separator are looked at, however long the line is.
function hasExecListener(rawText) {
    let tool = '';
    for (const word of rawText.split(/\s+/)) {
        if (!word) continue;
        const bare = bareWord(word);
        const name = bare.slice(bare.lastIndexOf('/') + 1).toLowerCase();
        if (LISTENER_TOOLS.has(name) || name === 'socat') { tool = name; }
        else if (tool) {
            if (tool === 'socat' ? SOCAT_PROGRAM_ADDRESS.test(bare) : LISTENER_OPTION.test(bare)) return true;
        }
        if (tool && COMMAND_SEPARATORS.has(word[word.length - 1])) tool = '';
    }
    return false;
}

// Only these schemes are named in a signal: a scheme-like word of any other kind may be text the masking withholds, so it is
// reported as the single fact `otherScheme`.
export const KNOWN_URI_SCHEMES = new Set([
    'http', 'https', 'ftp', 'ftps', 'sftp', 'ssh', 'scp', 'git', 'file', 'tcp', 'udp', 'ws', 'wss', 'socks4', 'socks5', 'smb', 'nfs',
    'ldap', 'ldaps', 'redis', 'mongodb', 'postgres', 'postgresql', 'mysql', 'amqp', 'mqtt', 's3', 'gs', 'stratum', 'stratum+tcp',
    'stratum+ssl', 'stratum2+tcp', 'stratum1+tcp', 'daemon+tcp',
]);

export function computeSignals(rawText, { inline = false, masked = 0, overLimit = false } = {}) {
    const schemes = new Set();
    let otherScheme = false;
    for (const match of rawText.matchAll(URI_SCHEME)) {
        const scheme = match[1].toLowerCase();
        if (KNOWN_URI_SCHEMES.has(scheme)) schemes.add(scheme); else otherScheme = true;
        if (schemes.size >= 32) break;
    }
    return {
        uriSchemes: [...schemes].sort(),
        otherScheme,
        pipeToShell: PIPE_TO_SHELL.test(rawText),
        downloadTool: DOWNLOAD_TOOL.test(rawText),
        base64Decode: BASE64_DECODE.some((pattern) => pattern.test(rawText)),
        devTcpRedirect: DEV_TCP.test(rawText),
        inlineCode: Boolean(inline),
        execListener: hasExecListener(rawText),
        masked,
        overLimit: Boolean(overLimit),
    };
}

export function splitArguments(bytes) {
    const text = Buffer.from(bytes).toString('utf8');
    if (text === '') return [];
    return (text.endsWith('\0') ? text.slice(0, -1) : text).split('\0');
}

export function digestOf(bytes) {
    return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Opening and publishing a script path are two decisions. A script the rule found is opened and fingerprinted whatever its name
// looks like (the reader opens it inside the agent with the agent's own rights, and skipping an oddly named one would be a way to
// hide it); only a path too long to be a file name is left `ambiguous`. Its path is published only when the masking of the whole
// command line published that very word unchanged and the text masking leaves it unchanged; otherwise the choice carries
// `path: null, pathWithheld: true`. The raw path is reachable only through `openPath()`, a function that is not an own enumerable
// property, so that it is in no copy, comparison, serialisation or record made of the choice.
function scriptChoiceOf(choice, args, maskedArgs) {
    if (choice.status !== 'found') return choice;
    if (Buffer.byteLength(choice.path) > 4096) return { status: 'ambiguous' };
    const raw = choice.path;
    const publish = maskedArgs[choice.index] === args[choice.index] && maskText(raw, { masked: 0 }) === raw;
    const result = { status: 'found', path: publish ? raw : null };
    if (!publish) result.pathWithheld = true;
    result.index = choice.index;
    Object.defineProperty(result, 'openPath', { value: () => raw, enumerable: false });
    return result;
}

// Whether two choices name the same script (the raw path of a withheld one is compared, never shown).
export function sameScript(a, b) {
    if (!a || !b || a.status !== b.status) return false;
    return a.status !== 'found' || (a.openPath() === b.openPath() && a.index === b.index);
}

const ENGINE_CLIENTS = new Set(['podman', 'docker']);

// Ploinky's own container-engine commands address containers by name or by id and run commands inside agents, whatever the
// monitoring says of those agents: only the program word is published, and the number of words that follow it.
function engineClientView(args, executable) {
    if (!ENGINE_CLIENTS.has(baseName(executable)) && !ENGINE_CLIENTS.has(baseName(args[0] || ''))) return null;
    const word = baseName(args[0] || executable) || 'engine';
    return {
        cmd: { text: `${word} <withheld words=${Math.max(0, args.length - 1)}>`, rawLength: Buffer.byteLength(word) + 1, args: 1, truncated: false },
        signals: computeSignals(word, { inline: false, masked: 0, overLimit: false }),
    };
}

// `bytes` is the raw command line as read (at most MAX_RAW_COMMAND_BYTES); `overLimit` says more existed.
// `literalExecutable` is the link text with its " (deleted)" suffix, given when the file may be merely named that way: the
// script choice is then also made under that name, and `scriptLiteral` holds it.
export function analyzeCommandLine(bytes, { executable = '', overLimit = false, literalExecutable = null, withholdEngine = false, inlineDigest = null } = {}) {
    const args = splitArguments(bytes);
    if (withholdEngine) {
        const view = engineClientView(args, executable);
        if (view) return { ...view, digest: digestOf(bytes), script: { status: 'none' }, scriptLiteral: null };
    }
    const rawText = args.join(' ');
    const masking = maskArguments(args, { executable, inlineDigest });
    const cut = cutUtf8(masking.args.join(' '));
    return {
        cmd: { text: cut.text, rawLength: bytes.length, args: args.length, truncated: cut.truncated || masking.clipped },
        signals: computeSignals(rawText, { inline: masking.inline, masked: masking.masked, overLimit }),
        digest: digestOf(bytes),
        script: scriptChoiceOf(pickScript(args, { executable }), args, masking.args),
        scriptLiteral: literalExecutable ? scriptChoiceOf(pickScript(args, { executable: literalExecutable }), args, masking.args) : null,
    };
}
