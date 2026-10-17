# Pi Tools

A workspace for Pi extensions maintained as independently publishable packages.

## Packages

| Package | Purpose |
|---|---|
| [`pi-hooks-rules`](packages/pi-hooks-rules/) | Manage tool hooks through `/hooks` and inject user-configured global and trusted-project rules. |
| [`pi-workspace-history`](packages/pi-workspace-history/) | Track workspace snapshots around agent turns and restore them with `/undo`, `/redo`, `/checkpoint`, and `/rewind`. |
| [`pi-hud`](packages/pi-hud/) | Always-on-top, multi-session Pi status overlay with responsive resizing. |

## Development

Requirements: Node.js 22.19 or newer and npm.

```bash
npm install
npm run check
```

The Pi SDK is pinned to `1.0.1` for its `brace-expansion` security fix. A scoped override keeps `pi-codemode` at `1.0.1`, since newer declarations removed `MCP_TYPESCRIPT_PREAMBLE`, which this SDK requires. Revisit the override when upgrading the SDK and rerun `npm run check`.

Each plugin belongs in `packages/<package-name>/`; cross-package tests belong in `test/`.
