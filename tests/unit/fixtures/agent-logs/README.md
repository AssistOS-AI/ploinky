# Agent log fixtures

`podman-timestamps.stdout.txt`, `podman-timestamps.stderr.txt` and `podman-timestamps.exit-code.txt` are real output, captured on 2026-12-03 from Podman 6.0.2 (macOS Podman machine, `journald` log driver) with:

```
podman run -d --pull=never --name agent-logs-fixture-20261203 docker.io/library/ubuntu:24.04 \
  sh -c 'echo "out line 1"; sleep 0.1; echo "err line 1" >&2; sleep 0.1; echo "out line 2 unicode: é ✓ 日本"; sleep 0.1; echo "err line 2" >&2; sleep 0.1; printf "out line 3 no trailing newline"'
podman logs --timestamps --tail 500 <container id> > podman-timestamps.stdout.txt 2> podman-timestamps.stderr.txt
```

The container was removed afterwards. The stdout and stderr pipes were captured separately; the exit code was 0. Every record starts with an RFC 3339 timestamp with a 9-digit fraction and the engine's local offset, followed by one space.

Any `docker-timestamps.*` file in this folder is hand-written, not captured from a Docker engine.
