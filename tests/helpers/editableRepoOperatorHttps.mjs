import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

const der = {
    tlv: (tag, ...parts) => {
        const body = Buffer.concat(parts);
        const length = body.length < 128 ? Buffer.from([body.length])
            : Buffer.concat([Buffer.from([0x80 | Math.ceil(body.length.toString(16).length / 2)]),
                Buffer.from(body.length.toString(16).padStart(Math.ceil(body.length.toString(16).length / 2) * 2, '0'), 'hex')]);
        return Buffer.concat([Buffer.from([tag]), length, body]);
    },
    oid: value => {
        const [first, second, ...rest] = value.split('.').map(Number);
        const bytes = [first * 40 + second];
        for (const part of rest) {
            const chunk = [part & 0x7f];
            for (let rest7 = part >> 7; rest7 > 0; rest7 >>= 7) chunk.unshift((rest7 & 0x7f) | 0x80);
            bytes.push(...chunk);
        }
        return der.tlv(0x06, Buffer.from(bytes));
    },
};
const seq = (...parts) => der.tlv(0x30, ...parts);
const name = cn => seq(der.tlv(0x31, seq(der.oid('2.5.4.3'), der.tlv(0x0c, Buffer.from(cn)))));
const utcTime = date => der.tlv(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/gu, '').slice(2, 14)}Z`));
const extension = (oid, value, critical = false) => seq(der.oid(oid),
    ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), der.tlv(0x04, value));

function certificate({ subject, issuer, publicKey, signingKey, serial, ca, hosts, issuerKeyId }) {
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const keyId = createHash('sha1').update(spki).digest();
    const algorithm = seq(der.oid('1.2.840.10045.4.3.2'));
    const extensions = [
        extension('2.5.29.19', ca ? seq(Buffer.from([0x01, 0x01, 0xff])) : seq(), true),
        extension('2.5.29.15', der.tlv(0x03, ca ? Buffer.from([0x01, 0x06]) : Buffer.from([0x07, 0x80])), true),
        extension('2.5.29.14', der.tlv(0x04, keyId)),
        extension('2.5.29.35', seq(der.tlv(0x80, issuerKeyId || keyId))),
        ...(hosts ? [extension('2.5.29.17', seq(...hosts.map(host => der.tlv(0x82, Buffer.from(host))))),
            extension('2.5.29.37', seq(der.oid('1.3.6.1.5.5.7.3.1')))] : []),
    ];
    const now = Date.now();
    const tbs = seq(der.tlv(0xa0, der.tlv(0x02, Buffer.from([2]))), der.tlv(0x02, Buffer.from([serial])), algorithm,
        name(issuer), seq(utcTime(new Date(now - 3600e3)), utcTime(new Date(now + 2 * 86400e3))), name(subject), spki,
        der.tlv(0xa3, seq(...extensions)));
    const signature = sign('sha256', tbs, signingKey);
    const body = seq(tbs, algorithm, der.tlv(0x03, Buffer.from([0]), signature)).toString('base64');
    return { pem: `-----BEGIN CERTIFICATE-----\n${body.match(/.{1,64}/gu).join('\n')}\n-----END CERTIFICATE-----\n`, keyId };
}

function makeCertificates(dir) {
    const caKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const leafKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ca = certificate({ subject: 'ploinky-test-ca', issuer: 'ploinky-test-ca', publicKey: caKeys.publicKey,
        signingKey: caKeys.privateKey, serial: 1, ca: true });
    const leaf = certificate({ subject: 'github.com', issuer: 'ploinky-test-ca', publicKey: leafKeys.publicKey,
        signingKey: caKeys.privateKey, serial: 2, ca: false, hosts: ['github.com', 'evil.example', 'gitlab.example'],
        issuerKeyId: ca.keyId });
    fs.writeFileSync(path.join(dir, 'ca.pem'), ca.pem);
    return { ca: path.join(dir, 'ca.pem'), key: leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: leaf.pem };
}

export async function operatorHttpsFixture(t, world, seed) {
    const project = path.join(world.base, 'served');
    const bare = path.join(project, 'o', 'r.git');
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    world.git(seed, 'clone', '-q', '--bare', seed, bare);
    world.git(bare, 'config', 'uploadpack.allowFilter', 'true');
    world.git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const certs = makeCertificates(world.base);
    const requests = [];
    const origin = http.createServer((req, res) => {
        const url = new URL(req.url, 'https://github.com');
        requests.push(url.pathname);
        const child = spawn('git', ['http-backend'], { env: {
            ...world.env, GIT_PROJECT_ROOT: project, GIT_HTTP_EXPORT_ALL: '1',
            PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method,
            CONTENT_TYPE: req.headers['content-type'] || '', GIT_PROTOCOL: req.headers['git-protocol'] || '',
            HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '',
        } });
        req.pipe(child.stdin);
        child.stdin.on('error', () => {});
        child.stderr.resume();
        const chunks = [];
        child.stdout.on('data', chunk => chunks.push(chunk));
        child.on('close', code => {
            const output = Buffer.concat(chunks);
            const boundary = output.indexOf('\r\n\r\n');
            if (code !== 0 || boundary < 0) {
                res.writeHead(500).end();
                return;
            }
            for (const line of output.subarray(0, boundary).toString('latin1').split('\r\n')) {
                const colon = line.indexOf(':');
                const name = line.slice(0, colon);
                const value = line.slice(colon + 1).trim();
                if (name.toLowerCase() === 'status') res.statusCode = Number.parseInt(value, 10);
                else res.setHeader(name, value);
            }
            res.end(output.subarray(boundary + 4));
        });
    });
    const sockets = new Set();
    const proxy = http.createServer();
    proxy.on('connect', (req, socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        if (req.url !== 'github.com:443') {
            socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
        }
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        origin.emit('connection', new tls.TLSSocket(socket, { isServer: true, key: certs.key, cert: certs.cert }));
    });
    try {
        await new Promise((resolve, reject) => {
            proxy.once('error', reject);
            proxy.listen(0, '127.0.0.1', resolve);
        });
    } catch (error) {
        if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
        t.skip(`loopback HTTPS unavailable (${error.code})`);
        return null;
    }
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => proxy.close(resolve));
    });
    return { proxyUrl: `http://127.0.0.1:${proxy.address().port}`, caFile: certs.ca, requests };
}
