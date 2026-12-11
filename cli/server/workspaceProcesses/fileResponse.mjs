import { createHash } from 'node:crypto';

// Sends the file with its declared length. Every chunk is hashed; the last one is held back until the digest of
// everything read is known, and when that digest or the length differs the connection is destroyed instead of finished.
export function sendFile(res, { stream, size }, sha256, { idleMs, scheduler, authorized }) {
    res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': size,
        'Cache-Control': 'no-store',
        'ploinky-file-sha256': sha256,
    });
    const hash = createHash('sha256');
    let held = null;
    let total = 0;
    let done = false;
    let idle = null;
    const stopIdle = () => { if (idle) { scheduler.clearTimeout(idle); idle = null; } };
    const fail = () => {
        stopIdle();
        done = true;
        stream.destroy();
        res.destroy();
    };
    // Re-armed on every chunk read and every drain of the response; also covers the last chunk after `end`.
    const progress = () => {
        stopIdle();
        if (res.destroyed || res.writableFinished) return;
        idle = scheduler.setTimeout(fail, idleMs);
        idle?.unref?.();
    };
    res.once('close', () => {
        stopIdle();
        if (!res.writableFinished) fail();
        else stream.destroy();
    });
    res.once('finish', stopIdle);
    res.on('drain', progress);
    stream.on('data', (chunk) => {
        if (done) return;
        if (!authorized()) { fail(); return; }
        progress();
        total += chunk.length;
        if (total > size) { fail(); return; }
        hash.update(chunk);
        const previous = held;
        held = chunk;
        if (previous && !res.write(previous)) {
            stream.pause();
            res.once('drain', () => { if (!done && authorized()) stream.resume(); else if (!done) fail(); });
        }
    });
    stream.once('end', () => {
        if (done) return;
        if (!authorized() || total !== size || hash.digest('hex') !== sha256) { fail(); return; }
        done = true;
        progress();
        res.end(held || undefined);
    });
    // A stream closed or failed before its end (for example because its agent was switched off) never finishes the answer.
    stream.once('error', () => { if (!done) fail(); });
    stream.once('close', () => { if (!done) fail(); });
    progress();
}
