// Which argument of an interpreter is "the script". Pure and table driven; the rule never guesses: an option the
// table does not know gives `ambiguous`. The interpreter is recognised by the base name of the program, never by
// the process name.

export function baseName(value) {
    const text = String(value || '');
    return text.slice(text.lastIndexOf('/') + 1);
}

const NODE_FLAGS = [
    '--no-warnings', '--trace-warnings', '--trace-deprecation', '--no-deprecation', '--enable-source-maps', '--expose-gc',
    '--expose_gc', '--harmony', '--use-strict', '--abort-on-uncaught-exception', '--experimental-vm-modules',
    '--experimental-modules', '--experimental-strip-types', '--experimental-transform-types', '--experimental-sqlite',
    '--experimental-websocket', '--inspect', '--inspect-brk', '--watch', '--test', '--preserve-symlinks',
    '--no-experimental-fetch', '--allow-natives-syntax', '--throw-deprecation', '--pending-deprecation',
    '--frozen-intrinsics', '--no-addons', '--no-global-search-paths', '--permission', '--silent', '--smol',
];
const NODE_FLAG_PREFIXES = [
    '--max-old-space-size=', '--max-semi-space-size=', '--max-http-header-size=', '--stack-size=', '--inspect=',
    '--inspect-brk=', '--inspect-port=', '--title=', '--unhandled-rejections=', '--input-type=', '--disable-warning=',
    '--watch-path=', '--experimental-default-type=', '--trace-event-categories=', '--dns-result-order=',
    '--stack-trace-limit=', '--allow-fs-read=', '--allow-fs-write=',
];
const NODE_VALUES = ['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '-C', '--conditions'];

// Each family lists the options it knows. `values` take an argument (next word, or `=value` for long options);
// `inline` options carry the program text; `letters` families also accept clusters of single-letter flags.
export const INTERPRETER_FAMILIES = Object.freeze({
    node: Object.freeze({
        flags: NODE_FLAGS, flagPrefixes: NODE_FLAG_PREFIXES, values: NODE_VALUES,
        inline: ['-e', '--eval', '-p', '--print'], inlineAttached: ['--eval=', '--print='],
    }),
    shell: Object.freeze({
        flags: ['--login', '--norc', '--noprofile', '--posix', '--restricted', '--noediting', '--verbose', '--debugger'],
        values: ['--rcfile', '--init-file'],
        letters: Object.freeze({ flags: 'ilexuvfnabhmtCkprBHEP', values: 'oO', inline: 'c', stdin: 's', ambiguous: '' }),
        plusOptions: true,
    }),
    python: Object.freeze({
        flags: ['--version', '--help'], values: [],
        letters: Object.freeze({ flags: 'BbdEiIOPqsStuvxVh?', values: 'WX', inline: 'c', stdin: '', ambiguous: 'm' }),
    }),
    perl: Object.freeze({
        flags: [], values: [],
        letters: Object.freeze({ flags: 'wWXTtlnpasSuUvVcdDhx0123456789ifF', values: 'I', inline: 'eE', stdin: '', ambiguous: '' }),
        attachedPrefixes: ['-M', '-m'],
    }),
    ruby: Object.freeze({
        flags: ['--version', '--help', '--verbose'], values: [],
        letters: Object.freeze({ flags: 'wWvcdlnpasSxhyK', values: 'Ir', inline: 'e', stdin: '', ambiguous: '' }),
    }),
    php: Object.freeze({
        flags: [], values: [],
        letters: Object.freeze({ flags: 'nqCHvhimlsw', values: 'dc', inline: 'rBRFE', stdin: '', ambiguous: '' }),
        scriptOptions: ['-f'],
    }),
    lua: Object.freeze({
        flags: [], values: ['-l'],
        letters: Object.freeze({ flags: 'ivEW', values: '', inline: '', stdin: '', ambiguous: '' }),
        inline: ['-e'],
    }),
});

const ENV_FLAGS = ['-i', '--ignore-environment', '-0', '--null', '-v', '--debug', '-'];
const ENV_VALUES = ['-u', '--unset', '-C', '--chdir'];
const ENV_AMBIGUOUS = ['-S', '--split-string'];

const BUN_SUBCOMMANDS = [
    'install', 'add', 'remove', 'test', 'build', 'x', 'create', 'init', 'pm', 'upgrade', 'repl', 'dev', 'update', 'link',
    'unlink', 'i', 'a', 'rm', 'outdated', 'publish', 'patch', 'info', 'audit', 'exec', 'feedback',
];
const DENO_SUBCOMMANDS = [
    'test', 'bench', 'fmt', 'lint', 'install', 'uninstall', 'task', 'repl', 'compile', 'check', 'doc', 'info', 'init',
    'add', 'remove', 'upgrade', 'publish', 'cache', 'bundle', 'types', 'coverage', 'jupyter', 'serve', 'outdated',
];

// Programs whose first positional word may be a subcommand: `run` is skipped, `eval` is inline code.
const SUBCOMMANDS = Object.freeze({
    bun: Object.freeze({ skip: ['run'], inline: [], ambiguous: BUN_SUBCOMMANDS }),
    deno: Object.freeze({ skip: ['run'], inline: ['eval'], ambiguous: DENO_SUBCOMMANDS }),
});

export function familyOf(base) {
    if (['node', 'nodejs', 'bun', 'deno'].includes(base)) return 'node';
    if (['sh', 'bash', 'dash', 'ash', 'zsh'].includes(base)) return 'shell';
    if (/^python(\d+(\.\d+)*)?$/.test(base)) return 'python';
    if (['perl', 'ruby', 'php', 'lua'].includes(base)) return base;
    return null;
}

const NONE = Object.freeze({ status: 'none' });
const INLINE = Object.freeze({ status: 'inline' });
const AMBIGUOUS = Object.freeze({ status: 'ambiguous' });

// Reads the cluster of single-letter options in `word` (for example `-ex` or `-lc`). Returns the outcome when the
// cluster decides the result, otherwise how many following words it consumed.
function readCluster(word, letters) {
    const body = word.slice(1);
    let consumed = 0;
    for (let at = 0; at < body.length; at += 1) {
        const letter = body[at];
        if (letters.inline.includes(letter)) return { result: INLINE };
        if (letters.stdin.includes(letter)) return { result: NONE };
        if (letters.ambiguous.includes(letter)) return { result: AMBIGUOUS };
        if (letters.values.includes(letter)) {
            if (at === body.length - 1) consumed += 1;
            break;
        }
        if (!letters.flags.includes(letter)) return { result: AMBIGUOUS };
    }
    return { consumed };
}

// How many words after the program word are looked at before the rule gives up (`ambiguous`): bounded work for any line.
export const MAX_SCAN_WORDS = 4096;

function scanEnvelope(args, from) {
    let index = from;
    const end = Math.min(args.length, from + MAX_SCAN_WORDS);
    while (index < end) {
        const word = args[index];
        if (/^[^=\s-][^=\s]*=/.test(word)) { index += 1; continue; }
        if (word === '--') { index += 1; break; }
        if (!word.startsWith('-') || word === '-') {
            if (word === '-') { index += 1; continue; }
            break;
        }
        if (ENV_AMBIGUOUS.includes(word) || ENV_AMBIGUOUS.some((name) => word.startsWith(`${name}=`))) return -2;
        if (ENV_FLAGS.includes(word)) { index += 1; continue; }
        if (ENV_VALUES.includes(word)) { index += 2; continue; }
        if (ENV_VALUES.some((name) => name.startsWith('--') && word.startsWith(`${name}=`))) { index += 1; continue; }
        return -2;
    }
    return index < args.length && index >= end ? -2 : index;
}

function scanFamily(family, base, args, from) {
    const end = Math.min(args.length, from + MAX_SCAN_WORDS);
    const subcommands = SUBCOMMANDS[base] || null;
    const flags = new Set(family.flags);
    const values = new Set(family.values);
    const inline = new Set(family.inline || []);
    const scriptOptions = new Set(family.scriptOptions || []);
    let index = from;
    let positionals = 0;
    while (index < end) {
        const word = args[index];
        if (word === '--') {
            return index + 1 < args.length ? { status: 'found', path: args[index + 1], index: index + 1 } : NONE;
        }
        if (word === '-') return NONE;
        const optionLike = word.startsWith('-') || (family.plusOptions && /^\+[A-Za-z]/.test(word));
        if (!optionLike) {
            if (subcommands && positionals === 0) {
                if (subcommands.skip.includes(word)) { positionals += 1; index += 1; continue; }
                if (subcommands.inline.includes(word)) return INLINE;
                if (subcommands.ambiguous.includes(word)) return AMBIGUOUS;
            }
            return { status: 'found', path: word, index };
        }
        if (inline.has(word) || (family.inlineAttached || []).some((prefix) => word.startsWith(prefix))) return INLINE;
        if (scriptOptions.has(word)) {
            return index + 1 < args.length ? { status: 'found', path: args[index + 1], index: index + 1 } : NONE;
        }
        if (flags.has(word) || (family.flagPrefixes || []).some((prefix) => word.startsWith(prefix))) { index += 1; continue; }
        if (values.has(word)) { index += 2; continue; }
        const longName = word.startsWith('--') ? word.slice(0, word.indexOf('=') < 0 ? word.length : word.indexOf('=')) : '';
        if (longName && word.includes('=') && values.has(longName)) { index += 1; continue; }
        if ((family.attachedPrefixes || []).some((prefix) => word.startsWith(prefix))) { index += 1; continue; }
        if (family.letters && !word.startsWith('--')) {
            const cluster = readCluster(word.startsWith('+') ? `-${word.slice(1)}` : word, family.letters);
            if (cluster.result) return cluster.result;
            index += 1 + cluster.consumed;
            continue;
        }
        return AMBIGUOUS;
    }
    return end < args.length ? AMBIGUOUS : NONE;
}

// `args` is the whole argument vector of strings; the program word is `args[start]` (0 for the program itself, or the position
// of an interpreter inside a wrapper's arguments). The interpreter is named by the executable, or, when that is `busybox`, by the
// applet in the first argument. Returns { status, path?, index? }.
export function pickScript(args, { executable = '', start = 0 } = {}) {
    if (!Array.isArray(args)) return NONE;
    let base = baseName(executable) || baseName(args[start]);
    let from = start + 1;
    if (base === 'busybox') {
        if (baseName(args[start]) === 'busybox') { base = baseName(args[start + 1] || ''); from = start + 2; } else base = baseName(args[start]);
    }
    if (base === 'env' || (!familyOf(base) && baseName(args[start]) === 'env')) {
        const next = scanEnvelope(args, from);
        if (next === -2) return AMBIGUOUS;
        if (next >= args.length) return NONE;
        base = baseName(args[next]);
        from = next + 1;
    }
    const name = familyOf(base);
    if (!name) return NONE;
    return scanFamily(INTERPRETER_FAMILIES[name], base, args, from);
}
