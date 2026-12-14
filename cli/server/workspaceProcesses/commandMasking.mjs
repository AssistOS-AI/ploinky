import { baseName, pickScript } from './scriptRule.mjs';

// What may leave the Router of one program's argument vector. A word is published only when it is recognised as harmless (the
// program word, an option name, a number or size, a path, a plain word, a URL reduced to scheme, host and port); every other
// word is withheld. The detection signals are computed from the raw text by the caller, so withholding blinds no rule.
// Nothing published is a function of withheld text beyond its length: no digest of it is ever computed here (inline code may
// carry a keyed digest that the caller computes). Every pattern runs on an input of bounded length or is a single character
// class: a command line comes from an agent and can be made adversarially long.

export const SENSITIVE_NAME_PARTS = Object.freeze([
    'password', 'passwd', 'pwd', 'token', 'secret', 'key', 'auth', 'credential', 'bearer', 'cookie', 'session',
]);

export const MAX_PROJECTED_BYTES = 4096;
// Only this much text is built (the rest would be cut anyway), and a longer word is never looked into.
const MASK_WINDOW_CHARS = 8192;
const MASK = '***';
const SENSITIVE_NAME = new RegExp(SENSITIVE_NAME_PARTS.join('|'), 'i');
// `pass` counts at the start of a name part, alone or with one of these endings (`--pass`, `passphrase`, `PASS_FILE`, `-passin`,
// `dbPass`), never inside a word (`bypass`, `compass`) nor before another ending (`--passthrough`, `passenger`). `pw` and `pin`
// count only as the whole name (`-pw`, `--pin`, `PIN`).
const PASS_START = /(?<![A-Za-z])pass(?:phrase|word|wd|file|in|out|code)?s?(?![A-Za-z])/i;
const PASS_CAMEL = /(?<=[a-z])Pass(?:[Pp]hrase|[Ww]ord|wd|[Ff]ile|[Ii]n|[Oo]ut|[Cc]ode)?s?(?![a-z])/;
const WHOLE_NAME = /^-{0,2}(?:pw|pin)$/i;
const isSensitive = (name) => SENSITIVE_NAME.test(name) || PASS_START.test(name) || PASS_CAMEL.test(name) || WHOLE_NAME.test(name);
const SCHEME_WORDS = new Set(['bearer', 'basic', 'digest', 'negotiate', 'token']);

// ----- free text: executable paths, script paths and names (published by the callers through maskText) -----

const NAME_VALUE = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,200})=("[^"]{0,1024}"|'[^']{0,1024}'|"[^"]*$|'[^']*$|[^\s&;'"]+)/g;
const HEADER_START = /^([A-Za-z0-9-]{1,64}):[ \t]*/;
const URL_USERINFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)([^/\s:@]*)(?::([^/\s@]*))?@/gi;
const AUTH_HEADER = /(\bauthorization\s{0,8}[:=]\s{0,8}(?:(?:bearer|basic|digest|token|negotiate)\s+)?)(?!\*\*\*)([^\s'"]+)/gi;
const BEARER_TOKEN = /\b(bearer|basic)\s+(?!\*\*\*)([A-Za-z0-9._~+/=-]{8,})/gi;
const LONG_TOKEN = /[A-Za-z0-9+_=-]{32,}/g;

function randomLooking(token) {
    if (token.includes(MASK)) return false;
    const counts = new Map();
    for (const char of token) counts.set(char, (counts.get(char) || 0) + 1);
    let entropy = 0;
    for (const count of counts.values()) {
        const share = count / token.length;
        entropy -= share * Math.log2(share);
    }
    if (entropy < 3.2) return false;
    if (/^[0-9a-f]+$/i.test(token)) return true;
    if (/[0-9]/.test(token) && /[A-Za-z]/.test(token)) return true;
    return /[a-z]/.test(token) && /[A-Z]/.test(token) && entropy >= 4.2;
}

// Text rules applied to one piece of free text: every replacement is counted in `counter.masked`.
export function maskText(text, counter) {
    const count = () => { counter.masked += 1; };
    let value = String(text);
    const header = HEADER_START.exec(value);
    if (header && value.length > header[0].length && SENSITIVE_NAME.test(header[1]) && !/authorization/i.test(header[1])) {
        count();
        return `${header[1]}: ${MASK}`;
    }
    value = value.replace(URL_USERINFO, (_whole, scheme) => {
        count();
        return `${scheme}${MASK}@`;
    });
    value = value.replace(AUTH_HEADER, (_whole, lead) => { count(); return `${lead}${MASK}`; });
    value = value.replace(BEARER_TOKEN, (_whole, scheme) => { count(); return `${scheme} ${MASK}`; });
    value = value.replace(NAME_VALUE, (whole, name, content) => {
        if (!isSensitive(name)) return whole;
        if (content === MASK || content === `"${MASK}"` || content === `'${MASK}'`) return whole;
        count();
        return `${name}=${MASK}`;
    });
    value = value.replace(LONG_TOKEN, (token) => {
        if (!randomLooking(token)) return token;
        count();
        return MASK;
    });
    return value;
}

// ----- the words that are published -----

const PLAIN = /^[\p{L}\p{N}._-]{1,64}$/u;
const NUMBER = /^\d{1,20}(?:\.\d{1,20})?[A-Za-z%]{0,3}$/;
const LONG_OPTION = /^--[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// A single-dash option name is a cluster of at most four letters (`-v`, `-rf`, `-xvzf`), a number (`-1`, `-20`), or one of the
// fixed Java and compiler forms `-Xmx512m` (`-Xms`, `-Xss`, `-Xmn`) and `-O2` (`-O0` to `-O3`, `-Os`, `-Og`, `-Oz`, `-Ofast`); before
// `=` also a Java property name (`-Djava.io.tmpdir`). Any other single-dash word may be a value glued to its option
// (`-phunterTwoQ`, `-config`) and is published as the dash and its first letter followed by `***`.
const SHORT_OPTION = /^-(?:[A-Za-z]{1,4}|\d{1,20}(?:\.\d{1,20})?|X(?:mx|ms|ss|mn)\d{1,10}[kKmMgGtT]?|O(?:[0-3sgz]|fast))$/;
const JAVA_PROPERTY = /^-D[A-Za-z_][A-Za-z0-9_-]{0,30}(?:\.[A-Za-z_][A-Za-z0-9_-]{0,30}){0,8}$/;
// A path is made of these characters only (the contract's list of excluded ones, turned into the list of allowed ones).
const PATH_CHARACTERS = /^[\p{L}\p{N}._+,~/-]+$/u;
// `@` is allowed in a path only as the first character of a part that follows a slash, an npm scope (`node_modules/@org/pkg`).
// A login at a host (`user@host`, `user@host:/path`, `user:password@host/path`) has its `@` elsewhere or a `:`, and is withheld.
const SCOPE = /\/@(?=[\p{L}\p{N}])/gu;
const URL_START = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\//;
const HOST_PORT = /^(?:[A-Za-z0-9.-]{0,253}|\[[0-9A-Fa-f:.]{1,45}\])(?::\d{1,5})?$/;
const URL_PART = /^[\p{L}\p{N}._+,~-]*$/u;
const WHITE_SPACE = /\s/;
const ONLY_WHITE_SPACE = /^\s+$/;
const ASSIGNMENT_WORD = /^[^=\s-][^=\s]*=/;
const LETTER_CLUSTER = /^-[A-Za-z]+$/;
const FILE_NAME = /\.[A-Za-z][A-Za-z0-9]{0,7}$/;

const notRandom = (text) => text.length < 32 || !randomLooking(text);
const isName = (text) => text.length <= 64 && PLAIN.test(text) && notRandom(text);
const isNumber = (text) => text.length <= 44 && NUMBER.test(text);
// `beforeEquals`: the name part of `name=value`, where a Java property name is accepted as well.
const isOption = (text, beforeEquals = false) => text.length <= 66 && notRandom(text.replace(/^-+/, ''))
    && (LONG_OPTION.test(text) || SHORT_OPTION.test(text) || (beforeEquals && JAVA_PROPERTY.test(text)));
// A single-dash word that is not an option name: the dash and its first letter, then `***`.
const gluedOption = (word) => (/^-[A-Za-z]/.test(word) ? `${word.slice(0, 2)}${MASK}` : MASK);

// Placeholders hold the length only. Inline code may carry a keyed digest computed by the caller, whose key never leaves the
// Router; without one, nothing but the length is published.
const argumentPlaceholder = (text) => `<argument length=${Buffer.byteLength(text)}>`;
function inlinePlaceholder(text, inlineDigest) {
    const keyed = typeof inlineDigest === 'function' ? String(inlineDigest(text)) : '';
    return /^[0-9a-f]{16,128}$/i.test(keyed) ? `<inline length=${Buffer.byteLength(text)} keyed=${keyed}>` : `<inline length=${Buffer.byteLength(text)}>`;
}

// A part of a path: published unless it holds other characters or is a random-looking string.
const partView = (part) => (URL_PART.test(part) && notRandom(part) ? part : MASK);
const ROOTED = /^(?:\/|\.\.?\/|~\/)/;
const BASE64_CHARACTERS = /^[A-Za-z0-9+/]+$/;
// A string of base64 characters with slashes (`wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY`) that looks random once they are removed.
const base64Looking = (word) => word.length >= 16 && BASE64_CHARACTERS.test(word) && randomLooking(word.replace(/\//g, ''));

// A path; a random-looking part of a rooted path is withheld. A relative word with slashes (not starting with `/`, `./`, `../` or
// `~/`) is a path only when no part is random-looking and the whole is not a base64-looking string.
function pathView(word) {
    if (!word.includes('/') || !PATH_CHARACTERS.test(word.replace(SCOPE, '/'))) return null;
    const parts = word.split('/').map((part) => (part[0] === '@' ? `@${partView(part.slice(1))}` : partView(part)));
    if (!ROOTED.test(word) && (parts.some((part) => part.endsWith(MASK)) || base64Looking(word))) return null;
    return parts.join('/');
}

// Scheme, host and port. The user, and any path, query or fragment (tokens live in webhook and bot URLs), are withheld: the user
// as `***@`, everything after the host and port as `/***`.
function urlView(word) {
    const start = word.indexOf('://') + 3;
    let end = start;
    while (end < word.length && word[end] !== '/' && word[end] !== '?' && word[end] !== '#') end += 1;
    const authority = word.slice(start, end);
    const at = authority.lastIndexOf('@');
    const hostPort = authority.slice(at + 1);
    const host = hostPort.length <= 300 && HOST_PORT.test(hostPort) ? hostPort : MASK;
    return `${word.slice(0, start)}${at < 0 ? '' : `${MASK}@`}${host}${end < word.length ? `/${MASK}` : ''}`;
}

// `name=value`: the value is published only when it is a number, a size or a path and the name is not sensitive.
function valueView(name, value) {
    if (value === '' || (!isSensitive(name) && (isNumber(value) || pathView(value) === value))) return `${name}=${value}`;
    return `${name}=${MASK}`;
}

// A value given to an environment option: `NAME=***`, or `***` when it is not an assignment with a plain name.
function assignmentView(word) {
    const equals = word.indexOf('=');
    const name = equals > 0 ? word.slice(0, equals) : '';
    return isName(name) ? `${name}=${MASK}` : MASK;
}

// The published form of a word that no context withholds.
function publicView(word) {
    if (word === '' || word === '-' || word === '--') return word;
    const equals = word.indexOf('=');
    if (equals > 0) {
        const name = word.slice(0, equals);
        if (name[0] === '-' ? isOption(name, true) : isName(name)) return valueView(name, word.slice(equals + 1));
    }
    if (WHITE_SPACE.test(word)) return argumentPlaceholder(word);
    if (word[0] === '-') return isOption(word) ? word : gluedOption(word);
    if (URL_START.test(word)) return urlView(word);
    if (isNumber(word) || isName(word)) return word;
    return pathView(word) ?? MASK;
}

// Whether the word after this one is withheld because this one carries a sensitive name: an option (`--password`,
// `-token`), a header with `:` or `=` and no value (`X-Api-Key:`, `PASSWORD=`), a scheme word (`Bearer`, `Authorization:Bearer`),
// or a plain word holding a sensitive name (`AUTH`, `aws_secret_access_key`, `user.password`). Only the last token of the
// word's last 256 characters is looked at; a path does not count, nor does a file name whose extension holds no sensitive name
// (`auth-server.js`). The word after a word too long to be looked into is withheld.
function withholdsNext(word, index) {
    if (index === 0) return false;
    if (word.length > MASK_WINDOW_CHARS) return true;
    let end = word.length;
    while (end > 0 && WHITE_SPACE.test(word[end - 1])) end -= 1;
    const from = Math.max(0, end - 256);
    let start = end;
    while (start > from && !WHITE_SPACE.test(word[start - 1])) start -= 1;
    const token = word.slice(start, end);
    if (!token || pathView(token) !== null) return false;
    const extension = FILE_NAME.exec(token);
    if (extension && token[0] !== '-' && PLAIN.test(token) && !isSensitive(extension[0].slice(1))) return false;
    const separator = Math.max(token.lastIndexOf('='), token.lastIndexOf(':'));
    if (separator >= 0) {
        const value = token.slice(separator + 1);
        return value === '' ? isSensitive(token.slice(0, separator)) : SCHEME_WORDS.has(value.toLowerCase());
    }
    return isSensitive(token) || SCHEME_WORDS.has(token.toLowerCase());
}

// ----- listed programs -----

// `letters`: single-letter options whose value is a secret: 'attached' only as `-pVALUE` (a bare mysql `-p` prompts), 'value' as
// `-aVALUE`, `-a VALUE` or at the end of a cluster (`-sa VALUE`), 'env' the same with an assignment whose name stays readable.
// `words`: whole options taking such a value as the next word or after `=`. `assignments`: every NAME=value word is an
// assignment. `inline`: what introduces program text: a cluster of single letters containing one of `letters` (the next word is
// the text), one of `words` (the same), one of `prefixes` (the text attached), and with `attached` a letter right after the dash.
const PROGRAM_RULES = Object.freeze({
    mysql: { letters: { p: 'attached' } },
    sshpass: { letters: { p: 'value' } },
    'redis-cli': { letters: { a: 'value' }, words: { '--pass': 'value' } },
    curl: { letters: { u: 'value', U: 'value', b: 'value' }, words: { '--user': 'value', '--proxy-user': 'value', '--cookie': 'value', '--pass': 'value' } },
    wget: { letters: { u: 'value' }, words: { '--user': 'value' } },
    mongo: { letters: { p: 'value' } },
    openssl: { words: { '-pass': 'value', '-passin': 'value', '-passout': 'value', '-k': 'value' } },
    zip: { letters: { P: 'value' } },
    unzip: { letters: { P: 'value' } },
    '7z': { letters: { p: 'attached' } },
    rar: { letters: { p: 'attached' } },
    unrar: { letters: { p: 'attached' } },
    podman: { letters: { e: 'env', p: 'value' }, words: { '--env': 'env' } },
    docker: { letters: { e: 'env', p: 'value' }, words: { '--env': 'env' } },
    env: { assignments: true },
    shell: { inline: { letters: 'c' } },
    node: { inline: { letters: 'ep', words: ['-e', '--eval', '-p', '--print'], prefixes: ['--eval=', '--print='] } },
    python: { inline: { letters: 'c', attached: true } },
    perl: { inline: { letters: 'eE', attached: true } },
    ruby: { inline: { letters: 'e', attached: true } },
    php: { inline: { letters: 'rBRE', attached: true } },
});
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ash', 'ksh', 'mksh', 'su', 'runuser']);

// The rule a word names by its base name, without regard to case: the MySQL and MongoDB clients by prefix (`mysqladmin`,
// `mariadb-11`, `mongodump`), a python of any version, a shell, or a listed program; '' for any other word.
function ruleOf(word) {
    if (word.length > MASK_WINDOW_CHARS) return '';
    const base = baseName(word).toLowerCase();
    if (!base || base.length > 64) return '';
    if (SHELLS.has(base)) return 'shell';
    if (base === 'nodejs' || base === 'bun') return 'node';
    if (/^python\d*(?:\.\d+)*$/.test(base)) return 'python';
    if (base.startsWith('mysql') || base.startsWith('mariadb')) return 'mysql';
    if (base.startsWith('mongo')) return 'mongo';
    if (base === '7za' || base === '7zr') return '7z';
    return Object.hasOwn(PROGRAM_RULES, base) ? base : '';
}

const onlyLetters = (word, from, to) => LETTER_CLUSTER.test(`-${word.slice(from, to)}`) || from === to;

// What the secret-carrying options of the programs in force make of `word`: `{ shown }` when the secret is attached, `{ next }`
// ('value' or 'env') when it is the following word, or null. Of the letters of one cluster the first that takes a value wins.
function secretOption(word, rules) {
    let best = null;
    for (const rule of rules) {
        for (const [name, kind] of Object.entries(rule.words || {})) {
            if (word === name) return { next: kind };
            if (word.startsWith(`${name}=`)) return { shown: `${name}=${kind === 'env' ? assignmentView(word.slice(name.length + 1)) : MASK}` };
        }
        if (!rule.letters || word.length < 2 || word[0] !== '-' || word[1] === '-') continue;
        for (const [letter, kind] of Object.entries(rule.letters)) {
            const at = word.indexOf(letter, 1);
            if (at < 0 || (kind === 'attached' && (at !== 1 || word.length === 2)) || !onlyLetters(word, 1, at)) continue;
            if (!best || at < best.at || (at === best.at && best.kind === 'attached')) best = { at, kind };
        }
    }
    if (!best) return null;
    const option = word.slice(0, best.at + 1);
    let rest = word.slice(best.at + 1);
    if (rest === '') return { next: best.kind };
    const equals = rest[0] === '=' ? '=' : '';
    rest = rest.slice(equals.length);
    return { shown: `${option}${equals}${best.kind === 'env' ? assignmentView(rest) : MASK}` };
}

// How `word` introduces program text under an interpreter's `inline` rule: `{ next }`, `{ at }` (the text starts there), or null.
function inlineOf(word, { words = [], prefixes = [], letters, attached = false }) {
    if (words.includes(word)) return { next: true };
    const prefix = prefixes.find((entry) => word.startsWith(entry));
    if (prefix) return { at: prefix.length };
    if (word.length < 2 || word[0] !== '-' || word[1] === '-') return null;
    if (LETTER_CLUSTER.test(word)) return [...letters].some((letter) => word.includes(letter)) ? { next: true } : null;
    return attached && letters.includes(word[1]) ? { at: 2 } : null;
}

// Returns the published argument list, how many words were changed, whether inline program text was seen, and whether the text
// was clipped (a word too long to be looked into, or a line longer than the window that is built).
//
// The rules of a listed program apply from the word whose base name names it to the end of the line, together with the rules of
// every program named before it: a wrapper (`podman exec ctr ...`, `sudo`, `timeout 5`, `env`) hides nothing, and a later
// program word switches no earlier rule off. A word that merely equals a program name makes its rules apply too; that can
// withhold too much, never too little. An interpreter's inline-code options count only up to its script.
// `inlineDigest(text)`, when given, returns a hex digest (keyed by the caller) that inline code is published with.
export function maskArguments(args, { executable = '', inlineDigest = null } = {}) {
    const output = [];
    const inlineView = (text) => inlinePlaceholder(text, inlineDigest);
    let outputChars = 0;
    let masked = 0;
    let inline = false;
    let clipped = false;
    const publish = (word, shown) => {
        if (shown !== word) masked += 1;
        output.push(shown);
        outputChars += shown.length + 1;
    };
    const inForce = new Map();
    const regions = new Map();
    const enter = (name, index, programWord) => {
        const rule = PROGRAM_RULES[name];
        inForce.set(name, rule);
        const region = regions.get(name);
        // A program word inside the options of the same interpreter (an option's value) does not reopen them.
        if (rule.inline && !(region && index < region.end)) {
            const script = pickScript(args, { executable: programWord, start: index });
            regions.set(name, { start: index, end: script.status === 'found' ? script.index : Number.POSITIVE_INFINITY });
        }
    };
    const inlineTrigger = (word, index) => {
        if (word.length > MASK_WINDOW_CHARS) return null;
        for (const [name, region] of regions) {
            if (index <= region.start || index >= region.end) continue;
            const found = inlineOf(word, PROGRAM_RULES[name].inline);
            if (found) return found;
        }
        return null;
    };
    const fromExecutable = baseName(executable).toLowerCase() === 'busybox' ? '' : ruleOf(executable);
    if (fromExecutable) enter(fromExecutable, 0, executable);
    const fromFirst = ruleOf(args[0] || '');
    if (fromFirst && fromFirst !== fromExecutable) enter(fromFirst, 0, args[0]);
    const evalLine = baseName(args[0] || '') === 'eval';
    // What the word before asks of this one: withhold it, read it as an assignment, or take it as program text.
    let ask = null;
    for (let index = 0; index < args.length; index += 1) {
        const word = args[index];
        if (index > 0) {
            const name = ruleOf(word);
            if (name) enter(name, index, word);
        }
        const asked = ask;
        ask = null;
        const trigger = inlineTrigger(word, index);
        if (outputChars >= MASK_WINDOW_CHARS) {
            // Nothing more is built, but inline text further on is still noticed.
            clipped = true;
            const pending = Boolean(trigger?.next || (asked?.inline && word[0] === '-'));
            if (trigger?.at || (asked?.inline && !pending)) inline = true;
            if (pending) ask = { inline: true };
            continue;
        }
        if (index > 0 && evalLine) {
            inline = true;
            publish('', inlineView(args.slice(index).join(' ')));
            break;
        }
        if (asked && (word === '' || (word.length <= MASK_WINDOW_CHARS && ONLY_WHITE_SPACE.test(word)))) {
            // An empty word between an option and its value does not take the value's place.
            ask = asked;
            publish(word, publicView(word));
            continue;
        }
        if (word.length > MASK_WINDOW_CHARS) {
            // Never looked into or cut: published as its length and digest, or withheld whole when it is a value.
            clipped = true;
            if (asked?.inline) inline = true;
            publish(word, asked ? (asked.withhold || asked.env ? MASK : inlineView(word)) : argumentPlaceholder(word));
            ask = { withhold: true };
            continue;
        }
        const secret = secretOption(word, inForce.values());
        // An option between an inline option and the text (`sh -c -x CODE`, `bash -c -- CODE`, `python3 -Wonce -c CODE`): the text
        // is still to come.
        const stillToCome = Boolean(asked?.inline && !asked.withhold && !asked.env && (trigger?.next || word[0] === '-'));
        let shown;
        if (stillToCome) {
            shown = publicView(word);
        } else if (asked) {
            if (asked.inline) inline = true;
            shown = asked.withhold ? MASK : asked.env ? assignmentView(word) : inlineView(word);
        } else if (secret?.shown) {
            shown = secret.shown;
            if (trigger?.at) inline = true;
        } else if (trigger?.at) {
            inline = true;
            shown = `${word.slice(0, trigger.at)}${inlineView(word.slice(trigger.at))}`;
        } else if (inForce.has('env') && ASSIGNMENT_WORD.test(word)) {
            shown = assignmentView(word);
        } else {
            shown = publicView(word);
        }
        publish(word, shown);
        const withhold = secret?.next === 'value' || withholdsNext(word, index);
        const env = secret?.next === 'env';
        const code = Boolean(trigger?.next) || stillToCome;
        if (withhold || env || code) ask = { withhold, env, inline: code };
    }
    return { args: output, masked, inline, clipped };
}

// Cuts to `limit` bytes without splitting a character.
export function cutUtf8(text, limit = MAX_PROJECTED_BYTES) {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length <= limit) return { text, truncated: false };
    let end = limit;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
    return { text: bytes.subarray(0, end).toString('utf8'), truncated: true };
}
