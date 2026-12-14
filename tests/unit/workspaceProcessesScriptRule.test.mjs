import assert from 'node:assert/strict';
import test from 'node:test';

import { pickScript } from '../../cli/server/workspaceProcesses/scriptRule.mjs';

// [executable, argument vector, expected status, expected script path]
const TABLE = [
    ['/usr/bin/node', ['node', 'app.js'], 'found', 'app.js'],
    ['/usr/bin/node', ['node', '--no-warnings', '--max-old-space-size=512', 'app.js', '--flag'], 'found', 'app.js'],
    ['/usr/bin/node', ['node', '-r', 'dotenv/config', '--import', './x.mjs', '--env-file', '.env', 'app.js'], 'found', 'app.js'],
    ['/usr/bin/node', ['node', '--require=./a.js', 'b.js'], 'found', 'b.js'],
    ['/usr/bin/node', ['node', '--', '-weird.js'], 'found', '-weird.js'],
    ['/usr/bin/nodejs', ['nodejs', '/code/server.js'], 'found', '/code/server.js'],
    ['/usr/bin/node', ['node', '-e', 'x'], 'inline'],
    ['/usr/bin/node', ['node', '--print', '1'], 'inline'],
    ['/usr/bin/node', ['node', '--eval=1'], 'inline'],
    ['/usr/bin/node', ['node'], 'none'],
    ['/usr/bin/node', ['node', '-'], 'none'],
    ['/usr/bin/node', ['node', '--some-future-option', 'app.js'], 'ambiguous'],
    ['/usr/bin/bun', ['bun', 'run', 'index.ts'], 'found', 'index.ts'],
    ['/usr/bin/bun', ['bun', 'index.ts'], 'found', 'index.ts'],
    ['/usr/bin/bun', ['bun', 'install'], 'ambiguous'],
    ['/usr/bin/deno', ['deno', 'run', '-A', 'main.ts'], 'ambiguous', undefined, 'deno -A is not in the table, so the rule does not guess'],
    ['/usr/bin/deno', ['deno', 'eval', '1'], 'inline'],
    ['/usr/bin/deno', ['deno', 'test'], 'ambiguous'],
    ['/bin/sh', ['sh', '/code/start.sh'], 'found', '/code/start.sh'],
    ['/bin/bash', ['bash', '-e', '-x', 'run.sh', 'arg'], 'found', 'run.sh'],
    ['/bin/bash', ['bash', '-ex', 'run.sh'], 'found', 'run.sh'],
    ['/bin/bash', ['bash', '-o', 'pipefail', 'run.sh'], 'found', 'run.sh'],
    ['/bin/bash', ['bash', '--norc', 'run.sh'], 'found', 'run.sh'],
    ['/bin/bash', ['bash', '-c', 'echo hi'], 'inline'],
    ['/bin/bash', ['bash', '-lc', 'echo hi'], 'inline'],
    ['/bin/dash', ['dash', '-s'], 'none'],
    ['/bin/sh', ['sh'], 'none'],
    ['/bin/zsh', ['zsh', '--unknown-long', 'run.sh'], 'ambiguous'],
    ['/bin/ash', ['ash', '-Z', 'run.sh'], 'ambiguous'],
    ['/usr/bin/python3', ['python3', 'tool.py', '-c', 'later'], 'found', 'tool.py'],
    ['/usr/bin/python3.12', ['python3.12', '-u', 'tool.py'], 'found', 'tool.py'],
    ['/usr/bin/python', ['python', '-W', 'ignore', 'tool.py'], 'found', 'tool.py'],
    ['/usr/bin/python3', ['python3', '-Bu', 'tool.py'], 'found', 'tool.py'],
    ['/usr/bin/python3', ['python3', '-c', 'print(1)'], 'inline'],
    ['/usr/bin/python3', ['python3', '-m', 'http.server'], 'ambiguous'],
    ['/usr/bin/python3', ['python3', '--made-up', 'x.py'], 'ambiguous'],
    ['/usr/bin/perl', ['perl', '-w', 'x.pl'], 'found', 'x.pl'],
    ['/usr/bin/perl', ['perl', '-e', 'print 1'], 'inline'],
    ['/usr/bin/perl', ['perl', '-I', 'lib', '-MPOSIX', 'x.pl'], 'found', 'x.pl'],
    ['/usr/bin/ruby', ['ruby', '-w', 'x.rb'], 'found', 'x.rb'],
    ['/usr/bin/ruby', ['ruby', '-e', 'puts 1'], 'inline'],
    ['/usr/bin/php', ['php', 'x.php'], 'found', 'x.php'],
    ['/usr/bin/php', ['php', '-r', 'echo 1;'], 'inline'],
    ['/usr/bin/php', ['php', '-d', 'memory_limit=1G', '-f', 'x.php'], 'found', 'x.php'],
    ['/usr/bin/lua', ['lua', 'x.lua'], 'found', 'x.lua'],
    ['/usr/bin/lua', ['lua', '-e', 'print(1)'], 'inline'],
    ['/usr/bin/env', ['env', 'FOO=1', 'node', 'app.js'], 'found', 'app.js'],
    ['/usr/bin/env', ['env', '-i', 'A=b', 'python3', '-u', 't.py'], 'found', 't.py'],
    ['/usr/bin/env', ['env', '-u', 'HOME', 'sh', '-c', 'x'], 'inline'],
    ['/usr/bin/env', ['env', 'FOO=1'], 'none'],
    ['/usr/bin/env', ['env', '-S', 'node --x app.js'], 'ambiguous'],
    ['/usr/bin/env', ['env', 'ls', '/tmp'], 'none'],
    ['/usr/bin/ls', ['ls', '-la', '/tmp'], 'none'],
    ['/tmp/sleep', ['/tmp/sleep', '300'], 'none'],
];

test('the script rule gives the table result for each interpreter, option and edge form', () => {
    for (const [executable, args, status, path, why] of TABLE) {
        const result = pickScript(args, { executable });
        assert.equal(result.status, status, `${args.join(' ')} ${why || ''}`);
        if (path !== undefined) assert.equal(result.path, path, args.join(' '));
        else assert.equal(result.path, undefined, args.join(' '));
    }
});

test('the interpreter is recognised by the executable, never by the process name or a renamed argv[0]', () => {
    assert.equal(pickScript(['node', 'app.js'], { executable: '/tmp/not-node' }).status, 'none');
    assert.equal(pickScript(['harmless', 'app.js'], { executable: '/usr/bin/node' }).path, 'app.js');
    assert.equal(pickScript(['python3', 'x.py'], { executable: '/usr/bin/sleep' }).status, 'none');
});

test('a relative script path is returned as given for the reader to resolve against the working directory', () => {
    assert.deepEqual({ ...pickScript(['node', '../../etc/hostname'], { executable: '/usr/bin/node' }) }, { status: 'found', path: '../../etc/hostname', index: 1 });
});

test('the script index points at the script argument, after interpreter options and their values', () => {
    assert.equal(pickScript(['node', '-r', 'x', 'app.js'], { executable: '/usr/bin/node' }).index, 3);
    assert.equal(pickScript(['env', 'A=1', 'node', 'app.js'], { executable: '/usr/bin/env' }).index, 3);
});
