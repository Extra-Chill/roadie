# Channel sandbox

A channel in the channel policy file (`--channels-config`) can run the agent's shell as another system user, in a private view of the host. Use it when people who should not have the bot's own access share a channel with the agent.

```yaml
channels:
  "123":
    directory: /srv/shared
    sandbox:
      user: shared-agent
      writable: [project]   # below directory; default: nothing
      network: public       # none | public; default: none
```

Threads inherit the setting. Channels without `sandbox` are unchanged. A change applies from the next message, also in sessions that already exist: their agent process is restarted.

## Requirements

- Linux with systemd and cgroup v2, and Roadie running as root.
- `bwrap` (bubblewrap), `setpriv` (util-linux) and `systemd-run`. `network: public` also needs `nft` (nftables) and systemd with BPF support for its IP filter.
- `user` exists and owns its home directory. The home, the workspace and Roadie's data directory must be separate.
- Every `writable` path exists and is a directory that `user` can write to: Roadie does not change its ownership. Absolute paths, `..`, the workspace itself, `.pi`, `.git`, the top-level `uploads` and symlinks that lead out of the workspace are refused.

Before a session's process starts, Roadie runs a test command in the sandbox. If anything is missing, or the command does not report the user's uid, the session does not start and the chat shows why. There is no fallback to a normal shell. An `agent_backend` plugin must set `enforcesSandbox`, or sandboxed channels are refused.

## What the agent gets

- **bash** runs as `user` without capabilities, in its own user, mount, PID, IPC and UTS namespaces and with a cleared environment. It sees read-only system directories (`/usr/local` is empty), certificates and DNS settings, a user list with only `user`, a private `/tmp` for each command, the user's home (which persists) and the workspace. The workspace is read-only except for the `writable` paths, and its `.pi` directory is hidden.
- **Network**: `none` has no network. `public` reaches the internet and the systemd-resolved DNS stub, but not loopback, link-local, private, CGNAT/tailnet and ULA ranges or any address of the host.
- **Tools**: the file tools, MCP tools and every unknown tool are denied, over any other permission rule, because they run in the agent process outside the sandbox. `bash`, `task`, questions, the `roadie_*` tools and [plugin tools](../README.md#agent-tools) marked `sandboxSafe` work, unless another rule denies them.
- **Files**: regular files a command leaves in `$ROADIE_OUTBOX` are posted in the thread when it ends, up to 10 files and 25 MB together. Files people upload are readable under `uploads/`.

Raw shell commands (`!command`, `/run-shell-command`) and `roadie send --cwd` are refused. Project extensions and settings (`.pi/`) are not loaded, and a context file (`AGENTS.md`) that is a symlink out of the workspace is not read. Subagents and forks follow the policy of the channel they run in.

## Limits

- The agent process, its model access and the `roadie_*` tools stay outside the sandbox. The sandbox limits what shell commands can do, not what the conversation can say.
- With `network: public` a command can send anything it can read to the internet. It also shares the host's network namespace, so abstract Unix sockets of the host are reachable; services on them must check their peer. Use `none` when that matters.
- Host addresses are read when a command starts. An address added while it runs is not blocked for that command, unless it is in a private range.
- DNS under `network: public` needs the systemd-resolved stub at `127.0.0.53` or a public resolver in `/etc/resolv.conf`.
- Channels that share a `user` share its home and can read each other's files there. There are no CPU, memory or disk limits.
- `network: public` adds the nftables table `inet roadie_sandbox_<uid>`, which limits that user to port 53 at `127.0.0.53`. It stays after the command.

## Plugins

The `person` and `context_sections` filters receive `sandbox: { user, writable, network }` when the channel is sandboxed. Match the guidance you add to it: a note that says "read-only" makes the agent refuse edits the sandbox allows.
