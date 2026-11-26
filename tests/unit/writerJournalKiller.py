"""Test-only crash injector for writerReviewFixes.test.mjs (ported from the 40bf7b45 verification).

Prints 'ready'; reads one stdin line '<pid> <journal> <k> <timeout_s>'; prints 'armed'; waits until <journal> holds at
least k newline-terminated records, SIGSTOPs <pid>, re-reads the journal, SIGKILLs <pid> and prints one JSON line
with the last records. This kills the helper between two journal records, where no test barrier exists.
"""
import json
import os
import select
import signal
import sys
import time

print('ready', flush=True)
# Bounded wait for the arm line, and exit if the test closed stdin: a killer must never outlive its test.
ready, _, _ = select.select([sys.stdin], [], [], 60)
line = sys.stdin.readline() if ready else ''
if not line.strip():
    print(json.dumps({'reached': False, 'unarmed': True}), flush=True)
    sys.exit(0)
pid, journal, k, timeout = line.split()
pid, k, timeout = int(pid), int(k), float(timeout)
print('armed', flush=True)
deadline = time.monotonic() + timeout
size = -1
while time.monotonic() < deadline:
    try:
        current = os.stat(journal).st_size
    except FileNotFoundError:
        continue
    if current == size:
        continue
    size = current
    with open(journal, 'rb') as handle:
        data = handle.read()
    if data.count(b'\n') < k:
        continue
    try:
        os.kill(pid, signal.SIGSTOP)
    except ProcessLookupError:
        print(json.dumps({'reached': False, 'gone': True}), flush=True)
        sys.exit(0)
    with open(journal, 'rb') as handle:
        data = handle.read()
    events = []
    for line in [line for line in data.split(b'\n') if line.strip()][-3:]:
        try:
            entry = json.loads(line)
            events.append([entry.get('event'), entry.get('op'), entry.get('step')])
        except ValueError:
            events.append(['<torn>'])
    os.kill(pid, signal.SIGKILL)
    print(json.dumps({'reached': True, 'count': data.count(b'\n'), 'lastEvents': events}), flush=True)
    sys.exit(0)
print(json.dumps({'reached': False}), flush=True)
