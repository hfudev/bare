# bare

A minimalist, macOS-first code editor with persistent daemon-backed terminals, declarative-only plugins, zero AI features, zero telemetry, and no scripting plugin host.

## Layout

- `crates/bare-protocol`: shared IPC message types, NDJSON framing, cross-platform local socket endpoint resolution, and client helpers.
- `crates/bare-server`: lightweight background daemon that listens on the local socket and will own persistent PTY sessions and VT screen state.
- `crates/bare-cli`: `bare` command-line client (`ping`, `status`, `server start`, `server stop`).
- `src-tauri/`: Tauri v2 desktop wrapper bridging the frontend to `bare-server` via `bare-protocol`.
- `src/`: Vite, React, and TypeScript UI shell.

## Development & Verification

```sh
pnpm install
pnpm dev
pnpm exec tsc --noEmit && pnpm build
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo build --workspace
```

```sh
./target/debug/bare server start
./target/debug/bare status
./target/debug/bare ping
./target/debug/bare server stop
```

## Status & Roadmap

See [PRD.md](PRD.md) for the product vision, architecture, declarative plugin spec, format-on-save design, step-by-step roadmap, and current agent handoff status.
