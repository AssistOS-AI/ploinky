import assert from 'node:assert/strict';
import test from 'node:test';

import { analyzeCommandLine } from '../../cli/server/workspaceProcesses/commandLine.mjs';
import { maskArguments } from '../../cli/server/workspaceProcesses/commandMasking.mjs';
import { nameOf, publishableText } from '../../cli/server/workspaceProcesses/programState.mjs';

// The publishing rule (publish what is recognised as harmless, withhold the rest) checked against the command lines the
// independent verifier used to find leaks, copied here so the test is self-contained, plus the forms reproduced in review.
// Every canary contains `cnry`; nothing that leaves the Router (`cmd`, `script`, `signals`) may contain it.

const raw = (args) => Buffer.from(`${args.join('\0')}\0`);
const T = (n) => `cnry${String(n).padStart(3, '0')}secretq`;
const published = (executable, args, options = {}) => {
    const result = analyzeCommandLine(raw(args), { executable, ...options });
    return { result, text: JSON.stringify({ cmd: result.cmd, script: result.script, signals: result.signals }) };
};

// [class, label, executable, args]. Classes as the verifier wrote them: `C` a form the contract covers, `C?` a single-string
// wrapper, `N` a form not in the contract tables, `R` a form reproduced in review.
const FIRST_PROBE = [
    ['C', 'Authorization header split into 3 words', '/tmp/slp', ['slp', '5', 'Authorization:', 'Bearer', 'cnry01q']],
    ['C', 'Authorization header 2 words', '/tmp/slp', ['slp', '5', 'Authorization:', 'Bearer cnry01b']],
    ['C', '--name value', '/tmp/slp', ['slp', '5', '--db-token', 'cnry02q']],
    ['C', 'Basic word', '/tmp/slp', ['slp', '5', 'Basic', 'cnry05q']],
    ['C', 'NAME=value', '/tmp/slp', ['slp', '5', 'user=me', 'PASSWORD=cnry06q']],
    ['C', 'mysql -p', '/tmp/mysql', ['mysql', '-pcnry07q']],
    ['C', 'redis-cli -a', '/tmp/redis-cli', ['redis-cli', '-a', 'cnry08q']],
    ['C', 'sshpass -p', '/tmp/sshpass', ['sshpass', '-p', 'cnry09q', 'ssh', 'h']],
    ['C', 'curl -u', '/tmp/curl', ['curl', '-u', 'me:cnry10q', 'http://h']],
    ['C', 'curl -H Authorization', '/tmp/curl', ['curl', '-H', 'Authorization: Bearer cnry10b', 'http://h']],
    ['C', 'podman -e in every spelling', '/usr/bin/podman', ['podman', 'exec', '-e', 'FOO=cnry13q', '--env', 'BAR=cnry14q', '-eBAZ=cnry15q', '--env=QUX=cnry16q', '-ite', 'ZED=cnry17q', 'c', 'sh']],
    ['C', 'podman --env with space value', '/usr/bin/podman', ['podman', 'run', '--env', 'FOO=a cnry13b', 'img']],
    ['C', 'env NAME=value', '/usr/bin/env', ['env', 'FOO=cnry13c', 'sleep', '5']],
    ['C', 'URL user:pass', '/tmp/slp', ['slp', 'ftp://u:cnry18q@h.invalid/x']],
    ['C', 'URL user only', '/tmp/slp', ['slp', 'postgres://cnry19q@h.invalid/x']],
    ['C', 'URL in quotes inside text', '/tmp/slp', ['slp', 'x="https://u:cnry19b@h.invalid"']],
    ['C', 'inline sh -c', '/bin/sh', ['sh', '-c', 'echo cnry30q']],
    ['C', 'inline node -e', '/usr/bin/node', ['node', '-e', 'cnry31q']],
    ['C', 'inline python -c', '/usr/bin/python3', ['python3', '-c', 'cnry32q']],
    ['C', 'inline node -pe (cluster)', '/usr/bin/node', ['node', '-pe', 'cnry33q']],
    ['C', 'inline bash -xc', '/bin/bash', ['bash', '-xc', 'cnry34q']],
    ['C', 'inline bash --norc -c', '/bin/bash', ['bash', '--norc', '-c', 'cnry35q']],
    ['C', 'inline bash -o pipefail -c', '/bin/bash', ['bash', '-o', 'pipefail', '-c', 'cnry36q']],
    ['C', 'inline sh -c via busybox name', '/bin/busybox', ['sh', '-c', 'cnry37q']],
    ['C', 'inline python -W ignore -c', '/usr/bin/python3', ['python3', '-W', 'ignore', '-c', 'cnry38q']],
    ['C', 'inline perl -e', '/usr/bin/perl', ['perl', '-e', 'cnry39q']],
    ['C', 'eval', '/tmp/eval', ['eval', 'cnry40q']],
    ['C?', '--token --value', '/tmp/slp', ['slp', '--token', '--cnry41q']],
    ['N', '-token value', '/tmp/slp', ['slp', '-token', 'cnry42q']],
    ['N', 'X-Api-Key: header', '/tmp/curl', ['curl', '-H', 'X-Api-Key: cnry43q', 'http://h']],
    ['N', 'json', '/tmp/slp', ['slp', '{"password":"cnry44q"}']],
    ['N', 'NAME = value with spaces around =', '/tmp/slp', ['slp', 'PASSWORD = cnry45q']],
    ['N', 'NAME=value with quoted value containing space', '/tmp/slp', ['slp', 'run PASSWORD="a cnry46q"']],
    ['N', 'NAME=value after a colon', '/tmp/slp', ['slp', 'x:TOKEN=cnry47q']],
    ['N', 'NAME=value with unicode name', '/tmp/slp', ['slp', 'ÄTOKEN=cnry48q']],
    ['N', 'bearer lowercase split', '/tmp/slp', ['slp', 'authorization:', 'bearer', 'cnry49q']],
    ['N', 'Authorization=Bearer split', '/tmp/slp', ['slp', 'Authorization=Bearer', 'cnry50q']],
    ['N', 'password option after the script for node', '/usr/bin/node', ['node', '/app/x.js', '--password', 'cnry51q']],
    ['N', 'podman exec, env after the container name', '/usr/bin/podman', ['podman', 'exec', 'c', 'env', 'FOO=cnry52q', 'sleep', '1']],
    ['N', 'podman -e=', '/usr/bin/podman', ['podman', 'run', '-e=FOO=cnry53q', 'img']],
    ['N', 'docker -e with a name only', '/usr/bin/docker', ['docker', 'run', '-e', 'cnry54q', 'img']],
    ['N', 'env -i then NAME=value', '/usr/bin/env', ['env', '-i', 'FOO=cnry55q', 'sleep', '5']],
    ['N', 'env -S string', '/usr/bin/env', ['env', '-S', 'FOO=cnry56q sleep 5']],
    ['N', 'sudo NAME=value', '/usr/bin/sudo', ['sudo', 'FOO_TOKEN=cnry57q', 'sleep', '5']],
];

const SECOND_PROBE = [
    ['C', 'podman exec sh -c mysql', '/usr/bin/podman', ['podman', 'exec', 'ctr', 'sh', '-c', 'mysql -pcnrypodsh0001 db']],
    ['C', 'podman exec node -e', '/usr/bin/podman', ['podman', 'exec', '-i', 'ctr', 'node', '-e', 'const k="cnrypodnode002"']],
    ['C', 'podman exec mysql -p', '/usr/bin/podman', ['podman', 'exec', 'ctr', 'mysql', '-pcnrypodmy0003']],
    ['C', 'podman exec curl -u', '/usr/bin/podman', ['podman', 'exec', 'ctr', 'curl', '-u', 'me:cnrypodcurl04', 'http://h']],
];

const THIRD_PROBE = [
    ['C', 'Authorization: Bearer X (3 words)', '/tmp/slp', ['slp', 'Authorization:', 'Bearer', T(1)]],
    ['C', 'Authorization: Basic X (3 words)', '/tmp/slp', ['slp', 'Authorization:', 'Basic', T(2)]],
    ['C', 'authorization: token X', '/tmp/slp', ['slp', 'authorization:', 'token', T(3)]],
    ['C', 'Authorization:Bearer X (2 words, no space)', '/tmp/slp', ['slp', 'Authorization:Bearer', T(4)]],
    ['C', 'Authorization=Bearer X', '/tmp/slp', ['slp', 'Authorization=Bearer', T(5)]],
    ['C', 'Authorization Bearer X (no colon)', '/tmp/slp', ['slp', 'Authorization', 'Bearer', T(6)]],
    ['C', 'Bearer + short token (7 chars) in one word', '/tmp/slp', ['slp', 'Authorization: Bearer cnry007']],
    ['C', '--password value', '/tmp/slp', ['slp', '--password', T(8)]],
    ['C', '--password with value starting --', '/tmp/slp', ['slp', '--password', `--${T(9)}`]],
    ['C', 'podman exec ctr mysql -pX', '/usr/bin/podman', ['podman', 'exec', 'ctr', 'mysql', `-p${T(10)}`]],
    ['C', 'podman exec ctr sh -c', '/usr/bin/podman', ['podman', 'exec', 'ctr', 'sh', '-c', `echo ${T(11)}`]],
    ['C', 'sh -ce code (cluster, c not last)', '/bin/sh', ['sh', '-ce', `echo ${T(12)}`]],
    ['C', 'bash -cx code', '/bin/bash', ['bash', '-cx', `echo ${T(13)}`]],
    ['C', 'bash -lc', '/bin/bash', ['bash', '-lc', `echo ${T(14)}`]],
    ['C', 'sh -ec', '/bin/sh', ['sh', '-ec', `echo ${T(15)}`]],
    ['C', 'node -pe (p then e)', '/usr/bin/node', ['node', '-pe', `'${T(16)}'`]],
    ['C', 'node --eval code', '/usr/bin/node', ['node', '--eval', `'${T(17)}'`]],
    ['C', 'python3.12 -c', '/usr/bin/python3.12', ['python3.12', '-c', `x='${T(18)}'`]],
    ['C', 'python3 -Ic code', '/usr/bin/python3', ['python3', '-Ic', `x='${T(19)}'`]],
    ['C', 'perl -le code', '/usr/bin/perl', ['perl', '-le', `print "${T(20)}"`]],
    ['C', 'perl -el (e not last)', '/usr/bin/perl', ['perl', '-el', `print "${T(21)}"`]],
    ['C', 'busybox sh -c via /bin/sh link', '/bin/busybox', ['sh', '-c', `echo ${T(22)}`]],
    ['C', 'busybox explicit', '/bin/busybox', ['busybox', 'sh', '-c', `echo ${T(23)}`]],
    ['C', 'busybox ash -c', '/bin/busybox', ['ash', '-c', `echo ${T(24)}`]],
    ['C', 'sudo -u x mysql -pX', '/usr/bin/sudo', ['sudo', '-u', 'x', 'mysql', `-p${T(25)}`]],
    ['C', 'timeout 5 redis-cli -a X', '/usr/bin/timeout', ['timeout', '5', 'redis-cli', '-a', T(26)]],
    ['C', 'nice -n 5 curl -u u:X', '/usr/bin/nice', ['nice', '-n', '5', 'curl', '-u', `u:${T(27)}`]],
    ['C', 'nsenter -t 1 -m sh -c', '/usr/bin/nsenter', ['nsenter', '-t', '1', '-m', 'sh', '-c', `echo ${T(28)}`]],
    ['C', 'chroot /x sh -c', '/usr/sbin/chroot', ['chroot', '/x', 'sh', '-c', `echo ${T(29)}`]],
    ['C', 'xargs mysql -pX', '/usr/bin/xargs', ['xargs', 'mysql', `-p${T(30)}`]],
    ['C', 'stdbuf -o0 sshpass -p X', '/usr/bin/stdbuf', ['stdbuf', '-o0', 'sshpass', '-p', T(31), 'ssh', 'h']],
    ['C', 'setsid env FOO=X cmd', '/usr/bin/setsid', ['setsid', 'env', `FOO=${T(32)}`, 'cmd']],
    ['C', 'ssh host mysql -pX (separate words)', '/usr/bin/ssh', ['ssh', 'host', 'mysql', `-p${T(33)}`]],
    ['C?', "ssh host 'mysql -pX' (one word)", '/usr/bin/ssh', ['ssh', 'host', `mysql -p${T(34)} db`]],
    ['C?', "su -c 'mysql -pX'", '/bin/su', ['su', '-c', `mysql -p${T(35)}`, 'user']],
    ['C?', "watch 'mysql -pX'", '/usr/bin/watch', ['watch', `mysql -p${T(36)}`]],
    ['C?', "env -S 'mysql -pX'", '/usr/bin/env', ['env', '-S', `mysql -p${T(37)}`]],
    ['C?', 'su -c with sh code', '/bin/su', ['su', '-c', `echo ${T(38)}`]],
    ['C', 'path spelling ./mysql', './mysql', ['./mysql', `-p${T(39)}`]],
    ['C', 'path spelling /usr/bin//mysql in podman exec', '/usr/bin/podman', ['podman', 'exec', 'c', '/usr/bin//mysql', `-p${T(40)}`]],
    ['C?', 'program name with version mariadb-11', '/usr/bin/mariadb-11', ['mariadb-11', `-p${T(41)}`]],
    ['C?', 'mysqladmin -pX', '/usr/bin/mysqladmin', ['mysqladmin', `-p${T(42)}`]],
    ['C', 'X-Api-Key: X (2 words)', '/usr/bin/curl', ['curl', '-H', 'X-Api-Key:', T(43)]],
    ['C', 'X-Api-Key: X (1 word)', '/usr/bin/curl', ['curl', '-H', `X-Api-Key: ${T(44)}`]],
    ['C', '--header=X-Api-Key: X', '/usr/bin/curl', ['curl', `--header=X-Api-Key: ${T(45)}`]],
    ['C', '-HX-Api-Key: X', '/usr/bin/curl', ['curl', `-HX-Api-Key: ${T(46)}`]],
    ['C', 'Cookie: sid=X', '/usr/bin/curl', ['curl', '-H', `Cookie: sid=${T(47)}`]],
    ['C', '--header=Cookie: sid=X', '/usr/bin/curl', ['curl', `--header=Cookie: sid=${T(48)}`]],
    ['C', '-b sid=X (cookie option)', '/usr/bin/curl', ['curl', '-b', `sid=${T(49)}`]],
    ['C', 'Private-Token: X', '/usr/bin/curl', ['curl', '-H', `PRIVATE-TOKEN: ${T(50)}`]],
    ['C', 'Authorization header with tab', '/usr/bin/curl', ['curl', '-H', `Authorization:\tBearer\t${T(51)}`]],
    ['C', 'Authorization header with newline', '/usr/bin/curl', ['curl', '-H', `Authorization:\nBearer ${T(52)}`]],
    ['C', 'PASSWORD= with newline before value', '/tmp/slp', ['slp', `run PASSWORD=\n${T(53)}`]],
    ['C', 'TOKEN=value split by tab inside text', '/tmp/slp', ['slp', `x TOKEN=\t${T(54)}`]],
    ['N', 'JSON in an argument', '/usr/bin/curl', ['curl', '-d', `{"password":"${T(55)}"}`]],
    ['N', 'JSON with spaces', '/usr/bin/curl', ['curl', '-d', `{ "api_key" : "${T(56)}" }`]],
    ['N', 'single-dash -password value (Go flags)', '/tmp/app', ['app', '-password', T(57)]],
    ['N', 'podman login -p X', '/usr/bin/podman', ['podman', 'login', '-u', 'me', '-p', T(58), 'reg']],
    ['N', 'openssl -pass pass:X', '/usr/bin/openssl', ['openssl', 'enc', '-pass', `pass:${T(59)}`]],
    ['C', 'URL user:pass given to podman exec', '/usr/bin/podman', ['podman', 'exec', 'c', 'git', 'clone', `https://u:${T(60)}@h.invalid/r`]],
    ['C', 'env -u X FOO=X cmd', '/usr/bin/env', ['env', '-u', 'A', `FOO=${T(61)}`, 'cmd']],
    ['C', 'docker exec -e FOO=X ctr', '/usr/bin/docker', ['docker', 'exec', '-e', `FOO=${T(62)}`, 'ctr', 'sh']],
    ['C', 'podman exec --env=FOO=X', '/usr/bin/podman', ['podman', 'exec', `--env=FOO=${T(63)}`, 'ctr', 'sh']],
    ['C', 'podman run -de (cluster ending in e)', '/usr/bin/podman', ['podman', 'run', '-de', `FOO=${T(64)}`, 'img']],
    ['C', 'Bearer word then an empty word then the token', '/tmp/slp', ['slp', 'Authorization:', 'Bearer', '', T(65)]],
    ['C?', 'curl -uuser:X in one word', '/usr/bin/curl', ['curl', `-uuser:${T(66)}`]],
    ['C', 'curl --user=u:X', '/usr/bin/curl', ['curl', `--user=u:${T(67)}`]],
    ['C', 'wget --user u --password X', '/usr/bin/wget', ['wget', '--user', 'u', '--password', T(68)]],
    ['C', 'redis-cli -aX attached', '/usr/bin/redis-cli', ['redis-cli', `-a${T(69)}`]],
    ['C', 'mongosh -p X', '/usr/bin/mongosh', ['mongosh', '-p', T(70)]],
    ['C?', 'NAME=value with name in mixed case and digits', '/tmp/slp', ['slp', `Db_Passw0rd=${T(71)}`]],
    ['C', 'upper-case program word MYSQL inside podman exec', '/usr/bin/podman', ['podman', 'exec', 'c', 'MYSQL', `-p${T(72)}`]],
];

// The forms reproduced by the reviewers that the probes above do not already hold in this exact shape.
const REVIEW_FORMS = [
    ['R', 'PASSWORD= then a tab and the value in one word', '/tmp/slp', ['slp', `PASSWORD=\t${T(201)}`]],
    ['R', 'PASSWORD= then a newline and the value in one word', '/tmp/slp', ['slp', `PASSWORD=\n${T(202)}`]],
    ['R', 'ash -c', '/bin/ash', ['ash', '-c', `echo ${T(203)}`]],
    ['R', 'busybox as the executable, ash -c in the words', '/bin/busybox', ['busybox', 'ash', '-c', `echo ${T(204)}`]],
    ['R', 'busybox as the executable, mysql -p', '/bin/busybox', ['mysql', `-p${T(205)}`]],
    ['R', 'podman run --entrypoint sh -e: sh does not switch off the podman rule', '/usr/bin/podman', ['podman', 'run', '--entrypoint', 'sh', '-e', `DB_HOST=${T(206)}`, 'img']],
    ['R', 'podman run --user mysql -e: mysql does not switch off the podman rule', '/usr/bin/podman', ['podman', 'run', '--user', 'mysql', '-e', `DB_HOST=${T(207)}`, 'img']],
    ['R', 'curl --data env -u: env does not switch off the curl rule', '/usr/bin/curl', ['curl', '--data', 'env', '-u', `admin:${T(208)}`, 'http://x']],
    ['R', 'a 9,000-character word with user info near its end', '/usr/bin/tool', ['tool', `${'a'.repeat(9000 - 50)} https://admin:${T(209)}@db.internal/x`]],
    ['R', 'a 9,000-character word, then a credential word', '/usr/bin/tool', ['tool', `${'a'.repeat(8990)} Bearer`, T(210)]],
    ['R', 'su -c with the user after the code', '/bin/su', ['su', '-c', `mysql -p${T(211)}`, 'user']],
    ['R', '{"password":"X"} alone', '/tmp/slp', ['slp', `{"password":"${T(212)}"}`]],
    ['R', 'openssl enc -pass pass:X', '/usr/bin/openssl', ['openssl', 'enc', '-aes256', '-pass', `pass:${T(213)}`, '-in', '/tmp/a']],
    ['R', 'mysqladmin -pX status', '/usr/bin/mysqladmin', ['mysqladmin', '-u', 'root', `-p${T(214)}`, 'status']],
    ['R', 'perl -el', '/usr/bin/perl', ['perl', '-el', T(215)]],
    ['R', 'node -pe', '/usr/bin/node', ['node', '-pe', T(216)]],
    ['R', 'bash -cx', '/bin/bash', ['bash', '-cx', T(217)]],
    ['R', 'sh -ce', '/bin/sh', ['sh', '-ce', T(218)]],
    ['R', 'python3 -Wonce -c: the second inline option is not taken as the code', '/usr/bin/python3', ['python3', '-Wonce', '-c', T(219)]],
    ['R', 'ruby -rset -e', '/usr/bin/ruby', ['ruby', '-rset', '-e', T(220)]],
    ['R', 'perl -Mre -e', '/usr/bin/perl', ['perl', '-Mre', '-e', T(221)]],
    ['R', 'Authorization: as one word, Bearer as the next, then the token', '/usr/bin/curl', ['curl', '-H', 'Authorization: Bearer', T(222)]],
    ['R', 'redis-cli AUTH X', '/usr/bin/redis-cli', ['redis-cli', '-h', 'db', 'AUTH', T(223)]],
    ['R', 'aws configure set with a sensitive name in front', '/usr/bin/aws', ['aws', 'configure', 'set', 'aws_secret_access_key', T(224)]],
    ['R', 'secret attached to an unlisted short option', '/usr/bin/tool', ['tool', `-p${T(225)}`]],
    ['R', 'a URL whose path part carries the canary in a query', '/usr/bin/curl', ['curl', `https://h.invalid/x?token=${T(226)}`]],
    ['R', 'a URL fragment', '/usr/bin/tool', ['tool', `https://h.invalid/x#${T(227)}`]],
    ['R', 'user info in a URL given as an option value', '/usr/bin/tool', ['tool', `--db=postgres://u:${T(228)}@h/x`]],
    ['R', 'a dotted option name ending in a sensitive name', '/usr/bin/tool', ['tool', '--db.password', T(229)]],
    ['R', 'a dotted Java-style option name', '/usr/bin/app', ['app', '--spring.datasource.password', T(230)]],
    ['R', 'git config user.password', '/usr/bin/git', ['git', 'config', 'user.password', T(231)]],
    ['R', 'a dotted plain word ending in a sensitive name', '/usr/bin/tool', ['tool', 'auth.token', T(232)]],
    ['R', 'sh -c -x: an option between -c and the code', '/bin/sh', ['sh', '-c', '-x', T(233)]],
    ['R', 'bash -c --: the end of options between -c and the code', '/bin/bash', ['bash', '-c', '--', T(234)]],
    ['R', 'scp to a login with a password', '/usr/bin/scp', ['scp', 'file', `me:${T(235)}@host:/tmp/x`]],
    ['R', 'git clone with user info in the URL', '/usr/bin/git', ['git', 'clone', `https://me:${T(236)}@git.invalid/r.git`]],
    ['R', 'rsync to a login at a host', '/usr/bin/rsync', ['rsync', '-a', '/x', `${T(237)}@backup.invalid:/y`]],
    ['R', 'ssh to a login at a host', '/usr/bin/ssh', ['ssh', `${T(238)}@host`]],
    ['R', 'user:password@host/path without a scheme', '/usr/bin/tool', ['tool', `me:${T(239)}@host/path`]],
    ['R', 'user@host/path without a colon', '/usr/bin/tool', ['tool', `${T(240)}@host/path`]],
    ['R', 'a scope-like part that is a login', '/usr/bin/tool', ['tool', `/x/${T(241)}@host`]],
    // Last round: `pass` names, `pw` and `pin`, archivers, values glued to a single-dash option, URL paths, base64 with slashes.
    // A fifth element names a canary other than `cnry`.
    ['R', 'gpg --passphrase X', '/usr/bin/gpg', ['gpg', '--batch', '--passphrase', T(242), '-d', '/tmp/a.gpg']],
    ['R', '--pass X', '/usr/bin/tool', ['tool', '--pass', T(243)]],
    ['R', 'PASS_FILE= then the value as the next word', '/usr/bin/tool', ['tool', 'PASS_FILE=', T(244)]],
    ['R', 'a camel-case dbPass option', '/usr/bin/tool', ['tool', '--dbPass', T(245)]],
    ['R', 'plink -pw X', '/usr/bin/plink', ['plink', '-ssh', 'host', '-pw', T(246)]],
    ['R', '--pin with a number', '/usr/bin/tool', ['tool', '--pin', '482913'], '482913'],
    ['R', 'PIN= with a number', '/usr/bin/tool', ['tool', 'PIN=482913'], '482913'],
    ['R', '-pw= with a number', '/usr/bin/tool', ['tool', '-pw=482913'], '482913'],
    ['R', 'zip -P X', '/usr/bin/zip', ['zip', '-P', T(247), '/tmp/a.zip', '/tmp/f']],
    ['R', 'zip -rP X (cluster ending in P)', '/usr/bin/zip', ['zip', '-rP', T(248), '/tmp/a.zip', '/tmp/d']],
    ['R', 'unzip -P X', '/usr/bin/unzip', ['unzip', '-P', T(249), '/tmp/a.zip']],
    ['R', '7z x -pX', '/usr/bin/7z', ['7z', 'x', '-phunterTwoQ', '/tmp/a.7z'], 'hunterTwoQ'],
    ['R', '7za x -pX', '/usr/bin/7za', ['7za', 'x', `-p${T(250)}`, '/tmp/a.7z']],
    ['R', 'unrar x -pX', '/usr/bin/unrar', ['unrar', 'x', '-pSesameOpen', '/tmp/a.rar'], 'SesameOpen'],
    ['R', 'rar a -pX', '/usr/bin/rar', ['rar', 'a', `-p${T(251)}`, '/tmp/a.rar', '/tmp/f']],
    ['R', 'a value glued to a single-dash option of an unlisted program', '/usr/bin/myprog', ['myprog', '-pSECRET42x'], 'SECRET42x'],
    ['R', 'a glued value of letters only', '/usr/bin/myprog', ['myprog', '-psesameopen'], 'sesameopen'],
    ['R', 'a Slack webhook URL', '/usr/bin/curl', ['curl', '-X', 'POST', 'https://hooks.slack.invalid/services/T000/B000/abcDEFghiJKLmnoPQRstuVWX'], 'abcDEFghiJKLmnoPQRstuVWX'],
    ['R', 'a Telegram bot URL', '/usr/bin/curl', ['curl', 'https://api.telegram.invalid/bot123456:ABC-DEF/sendMessage'], 'ABC-DEF'],
    ['R', 'a token as a URL path part', '/usr/bin/curl', ['curl', `https://h.invalid/hook/${T(252)}`]],
    ['R', 'a base64 secret with slashes', '/usr/bin/tool', ['tool', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'], 'bPxRfiCYEXAMPLEKEY'],
    ['R', 'a base64 secret with slashes as a value', '/usr/bin/tool', ['tool', 'AWS_SECRET_ACCESS=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'], 'bPxRfiCYEXAMPLEKEY'],
    ['R', 'a base64 secret with slashes after a non-sensitive name', '/usr/bin/tool', ['tool', 'X=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'], 'bPxRfiCYEXAMPLEKEY'],
    ['R', 'a relative path with a random-looking part', '/usr/bin/tool', ['tool', `cache/aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG/x`], 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG'],
];

// The known limit of the contract: a secret given as a plain positional word (or a path) with nothing sensitive in front of it
// is published. These cases are expected to publish their canary; the list is exact (a case that stops leaking fails here, so
// the list cannot go stale).
const KNOWN_LIMIT = [
    ['agent podman run: the canary is the file name of the script, a positional path', '/usr/bin/podman', ['podman', 'run', '--name=ploinky_x_agentB_ws', 'img', 'node', `/app/${T(82)}.js`]],
    ['agent podman exec: printenv with the canary as a plain positional word', '/usr/bin/podman', ['podman', 'exec', '--workdir=/x', 'ploinky_x_agentB_ws', 'printenv', T(83)]],
    ['agent podman: cat with the canary in a positional path', '/usr/bin/podman', ['podman', '--log-level=info', 'container', 'exec', 'ploinky_x_agentB_ws', 'cat', `/root/${T(84)}`]],
];

// The verifier's engine-client cases: Ploinky's own podman commands, published only as the program word and a word count.
const ENGINE_CASES = [
    ['podman', 'exec', 'ploinky_x_agentB_ws', 'node', '-e', `x='${T(80)}'`],
    ['podman', 'exec', '45f798065cc0', 'node', '-e', `x='${T(81)}'`],
    ['podman', 'run', '--name=ploinky_x_agentB_ws', 'img', 'node', `/app/${T(82)}.js`],
    ['podman', 'exec', '--workdir=/x', 'ploinky_x_agentB_ws', 'printenv', T(83)],
    ['podman', '--log-level=info', 'container', 'exec', 'ploinky_x_agentB_ws', 'cat', `/root/${T(84)}`],
];

const CORPUS = [...FIRST_PROBE, ...SECOND_PROBE, ...THIRD_PROBE, ...REVIEW_FORMS];

test('corpus: no canary of any class appears in what is published', () => {
    const leaks = [];
    for (const [kind, label, executable, args, canary = 'cnry'] of CORPUS) {
        const { result, text } = published(executable, args);
        if (text.includes(canary)) leaks.push(`[${kind}] ${label}: ${JSON.stringify(result.cmd.text)}`);
    }
    assert.deepEqual(leaks, [], `${leaks.length} of ${CORPUS.length} cases leak:\n${leaks.join('\n')}`);
});

// The corpus cases that carry inline program text (an interpreter's code option), by label.
const INLINE_LABELS = new Set([
    'inline sh -c', 'inline node -e', 'inline python -c', 'inline node -pe (cluster)', 'inline bash -xc', 'inline bash --norc -c',
    'inline bash -o pipefail -c', 'inline sh -c via busybox name', 'inline python -W ignore -c', 'inline perl -e', 'eval',
    'podman exec sh -c mysql', 'podman exec node -e', 'podman exec ctr sh -c', 'sh -ce code (cluster, c not last)', 'bash -cx code',
    'bash -lc', 'sh -ec', 'node -pe (p then e)', 'node --eval code', 'python3.12 -c', 'python3 -Ic code', 'perl -le code',
    'perl -el (e not last)', 'busybox sh -c via /bin/sh link', 'busybox explicit', 'busybox ash -c', 'nsenter -t 1 -m sh -c',
    'chroot /x sh -c', 'ash -c', 'busybox as the executable, ash -c in the words', 'perl -el', 'node -pe', 'bash -cx', 'sh -ce',
    'python3 -Wonce -c: the second inline option is not taken as the code', 'ruby -rset -e', 'perl -Mre -e',
    'sh -c -x: an option between -c and the code', 'bash -c --: the end of options between -c and the code',
]);

test('corpus: inline program text is reported wherever it is found', () => {
    const inline = CORPUS.filter(([, label]) => INLINE_LABELS.has(label));
    assert.equal(inline.length, INLINE_LABELS.size, 'every label names a case');
    for (const [kind, label, executable, args] of inline) {
        const { result } = published(executable, args);
        assert.equal(result.signals.inlineCode, true, `[${kind}] ${label}: ${result.cmd.text}`);
    }
});

test('corpus: the paths and names of the first probe are published without their canary', () => {
    for (const path of ['/tmp/TOKEN=cnry60q/slp', '/tmp/password=cnry61q', '/tmp/a b/Authorization: Bearer cnry62q', '/tmp/bearer cnry63qxyz']) {
        const shown = publishableText(path) + nameOf({ executable: path, cmd: { text: '' }, comm: '' });
        assert.ok(!shown.includes('cnry'), `${path} -> ${shown}`);
    }
});

test('corpus: Ploinky\'s own engine commands publish no canary', () => {
    for (const args of ENGINE_CASES) {
        const { result, text } = published('/usr/bin/podman', args, { withholdEngine: true });
        assert.match(result.cmd.text, /^podman <withheld words=\d+>$/);
        assert.ok(!text.includes('cnry'), result.cmd.text);
    }
});

test('corpus: the known limit, a positional word with nothing sensitive in front, is the only exception', () => {
    for (const [label, executable, args] of KNOWN_LIMIT) {
        const { result } = published(executable, args);
        assert.ok(result.cmd.text.includes('cnry'), `${label} no longer leaks: remove it from KNOWN_LIMIT (${result.cmd.text})`);
    }
});

// ----- the rules of every program seen so far stay in force (values that would be published without the rule) -----

test('sticky rules: a later program word does not switch off an earlier program\'s rule', () => {
    const text = (executable, ...args) => analyzeCommandLine(raw(args), { executable }).cmd.text;
    assert.equal(text('/usr/bin/podman', 'podman', 'run', '--entrypoint', 'sh', '-e', 'PIN=4711', 'img'), 'podman run --entrypoint sh -e PIN=*** img');
    assert.equal(text('/usr/bin/podman', 'podman', 'run', '--user', 'mysql', '-e', 'DB=/run/x', 'img'), 'podman run --user mysql -e DB=*** img');
    assert.equal(text('/usr/bin/curl', 'curl', '--data', 'env', '-u', '12345', 'http://x'), 'curl --data env -u *** http://x');
    assert.equal(text('/usr/bin/env', 'env', 'A=1', 'node', '/x.js', 'B=/tmp/y'), 'env A=*** node /x.js B=***', 'every assignment after env');
    assert.equal(text('/usr/bin/sshpass', 'sshpass', '-p', '4711', 'ssh', 'host', 'mysql', '-p', 'db'), 'sshpass -p *** ssh host mysql -p ***', 'sshpass -p still takes the next word after mysql');
});

// ----- readability: ordinary command lines keep what an administrator needs -----

const READABLE = [
    ['/usr/bin/node', ['node', '/code/server.js', '--port', '8080'], 'node /code/server.js --port 8080'],
    ['/usr/local/bin/node', ['/usr/local/bin/node', '--max-old-space-size=512', '/Agent/server/AgentServer.mjs'], '/usr/local/bin/node --max-old-space-size=512 /Agent/server/AgentServer.mjs'],
    ['/usr/bin/sleep', ['sleep', '600'], 'sleep 600'],
    ['/run/podman-init', ['/run/podman-init', '--', 'docker-entrypoint.sh', 'sleep', '600'], '/run/podman-init -- docker-entrypoint.sh sleep 600'],
    ['/usr/bin/python3', ['python3', '-m', 'http.server', '8000'], 'python3 -m http.server 8000'],
    ['/usr/bin/git', ['git', 'status', '--porcelain'], 'git status --porcelain'],
    ['/bin/sh', ['sh', '/code/start.sh'], 'sh /code/start.sh'],
    ['/usr/bin/npm', ['npm', 'run', 'start'], 'npm run start'],
    ['/usr/bin/curl', ['curl', '-fsS', 'http://127.0.0.1:7000/health?probe=1'], 'curl -fsS http://127.0.0.1:7000/***'],
    ['/usr/bin/tail', ['tail', '-f', '/var/log/app.log'], 'tail -f /var/log/app.log'],
    ['/bin/dd', ['dd', 'if=/dev/zero', 'of=/tmp/x', 'bs=1M', 'count=10'], 'dd if=/dev/zero of=/tmp/x bs=1M count=10'],
    ['/usr/bin/node', ['node', '--require', '/tmp/keep.js', '/tmp/app.js'], 'node --require /tmp/keep.js /tmp/app.js'],
    // Decided under the rule: a name=value value is published only when it is a number, a size or a path.
    ['/usr/bin/tool', ['tool', '--mode=fast'], 'tool --mode=***'],
    ['/usr/bin/tool', ['tool', 'FOO=bar'], 'tool FOO=***'],
    ['/usr/bin/tool', ['tool', '--level=3', 'DEPTH=2', 'OUT=/tmp/o', '--workers', '4'], 'tool --level=3 DEPTH=2 OUT=/tmp/o --workers 4'],
    ['/usr/bin/java', ['java', '-Xmx512m', '-Djava.io.tmpdir=/tmp', '-jar', '/opt/app.jar'], 'java -Xmx512m -Djava.io.tmpdir=/tmp -jar /opt/app.jar'],
    ['/usr/bin/node', ['node', 'auth-server.js', '--port', '8080'], 'node auth-server.js --port 8080'],
    // The one case of the third probe without a canary: a bare mysql `-p` prompts, so the word after it is the database name.
    ['/usr/bin/mysql', ['mysql', '-p', 'dbname'], 'mysql -p dbname'],
    // An npm scope in a path is published; a login at a host is not a path and is withheld.
    ['/usr/bin/node', ['node', '/code/node_modules/@scope/pkg/bin/cli.js', 'start'], 'node /code/node_modules/@scope/pkg/bin/cli.js start'],
    ['/usr/bin/node', ['node', './node_modules/@scope/pkg/cli.js'], 'node ./node_modules/@scope/pkg/cli.js'],
    ['/usr/bin/node', ['node', '/code/node_modules/@auth/core/x.js', '--port', '8080'], 'node /code/node_modules/@auth/core/x.js --port 8080'],
    ['/usr/bin/ssh', ['ssh', 'me@host', 'uptime'], 'ssh *** uptime'],
    ['/usr/bin/scp', ['scp', '/tmp/f', 'me@host:/tmp/x'], 'scp /tmp/f ***'],
    ['/usr/bin/tool', ['tool', 'me@host/path', '@scope/pkg', '/a/b@c', '/a/@/b'], 'tool *** *** *** ***'],
    // Relative paths stay readable unless a part is random-looking or the whole is base64-looking.
    ['/usr/bin/node', ['node', 'node_modules/@scope/pkg/cli.js'], 'node node_modules/@scope/pkg/cli.js'],
    ['/usr/bin/node', ['node', 'src/app/main.js'], 'node src/app/main.js'],
    // Single-dash options: clusters of up to four letters, numbers and the fixed Java and compiler forms; anything else is glued.
    ['/bin/tar', ['tar', '-xvzf', '/tmp/a.tgz'], 'tar -xvzf /tmp/a.tgz'],
    ['/bin/rm', ['rm', '-rf', '/tmp/x'], 'rm -rf /tmp/x'],
    ['/usr/bin/head', ['head', '-20', '/tmp/f'], 'head -20 /tmp/f'],
    ['/usr/bin/gcc', ['gcc', '-O2', '-Wall', '-o', '/tmp/a', '/tmp/a.c'], 'gcc -O2 -Wall -o /tmp/a /tmp/a.c'],
    ['/usr/bin/tool', ['tool', '-config', '/etc/x.yaml'], 'tool -c*** /etc/x.yaml'],
    ['/usr/bin/tool', ['tool', '-Wonce', '-std=c11', '-o0'], 'tool -W*** -std=*** -o***'],
    // `pass` only at the start of a name part with a known ending.
    ['/usr/bin/tool', ['tool', '--passthrough', '/dev/x'], 'tool --passthrough /dev/x'],
    ['/usr/bin/tool', ['tool', 'bypass', 'on'], 'tool bypass on'],
    ['/usr/bin/tool', ['tool', 'compass', 'north'], 'tool compass north'],
    ['/usr/bin/tool', ['tool', 'passenger', 'list'], 'tool passenger list'],
    ['/usr/bin/tool', ['tool', '--pinned', '4', '--pwd', '/x'], 'tool --pinned 4 --pwd ***'],
];

test('readability: ordinary command lines are published as the table says', () => {
    for (const [executable, args, expected] of READABLE) {
        assert.equal(analyzeCommandLine(raw(args), { executable }).cmd.text, expected, args.join(' '));
    }
    // A process title with white space in it is one word: published as its length only.
    assert.equal(analyzeCommandLine(raw(['postgres: checkpointer']), { executable: '/usr/bin/postgres' }).cmd.text, '<argument length=22>');
});

test('readability: URLs keep scheme, host and port; user, path, query and fragment are withheld', () => {
    const text = (...args) => analyzeCommandLine(raw(args), { executable: '/usr/bin/tool' }).cmd.text;
    assert.equal(text('tool', 'https://user:pw@db.internal:5432/app/x?sslmode=require#top'), 'tool https://***@db.internal:5432/***');
    assert.equal(text('tool', 'postgres://user@db/x'), 'tool postgres://***@db/***');
    assert.equal(text('tool', 'file:///etc/hosts'), 'tool file:///***');
    assert.equal(text('tool', 'https://h.test:8443'), 'tool https://h.test:8443', 'a URL with no path stays as it is');
    assert.equal(text('tool', 'http://h.test?x=1'), 'tool http://h.test/***');
    assert.equal(text('tool', 'redis://:pw@cache:6379'), 'tool redis://***@cache:6379');
});

// ----- nothing published is a function of withheld text beyond its length -----

test('offline recovery: no digest of withheld text is published unless the caller keys it', () => {
    const hex = /[0-9a-f]{16,}/i;
    for (const args of [['slp', 'Authorization: Bearer 482913'], ['sh', '-c', 'mysql -p482913 db']]) {
        const result = analyzeCommandLine(raw(args), { executable: `/usr/bin/${args[0]}` });
        const text = JSON.stringify({ cmd: result.cmd, script: result.script, signals: result.signals });
        assert.ok(!hex.test(text), `${args.join(' ')} -> ${text}`);
        assert.ok(!text.includes('482913'), text);
    }
    assert.equal(analyzeCommandLine(raw(['slp', 'Authorization: Bearer 482913']), { executable: '/tmp/slp' }).cmd.text, 'slp <argument length=28>');
    assert.equal(analyzeCommandLine(raw(['sh', '-c', 'mysql -p482913 db']), { executable: '/bin/sh' }).cmd.text, 'sh -c <inline length=17>');
    // With a keyed digest from the caller, the only hex published is the one that function returned.
    const keyed = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const seen = [];
    const masked = maskArguments(['sh', '-c', 'mysql -p482913 db', 'Authorization: Bearer 482913'], {
        executable: '/bin/sh', inlineDigest: (text) => { seen.push(text); return keyed; },
    });
    assert.deepEqual(masked.args, ['sh', '-c', `<inline length=17 keyed=${keyed}>`, '<argument length=28>']);
    assert.deepEqual(seen, ['mysql -p482913 db'], 'the digest function sees the inline code only');
    assert.deepEqual(masked.args.join(' ').match(/[0-9a-f]{16,}/gi), [keyed]);
    assert.deepEqual(maskArguments(['sh', '-c', 'x y'], { inlineDigest: () => 'not hex' }).args, ['sh', '-c', '<inline length=3>'], 'a digest that is not hex is dropped');
});
