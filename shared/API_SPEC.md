# NodeMesh REST & WebSocket Contract

Server runs on `http://localhost:4174` (WebSocket at `ws://localhost:4174/ws`).
Web dev server runs on `http://localhost:4173` and proxies `/api/*` and `/ws` to `http://localhost:4174`.

Browser requests use the origin serving the UI. Trusted additional browser origins can be configured explicitly with `MUTUCODE_ALLOWED_ORIGINS` (comma-separated, subject to the cross-site request check).
Set `Content-Type: application/json` on API POST requests, including endpoints with an empty body.

All shared TypeScript types live in `shared/types.ts`.

## REST Endpoints

### Providers
- `GET /api/providers` → `{ providers: DetectedProvider[] }`
  Auto-detects installed local CLIs (`claude`, `codex`, `opencode`, `cursor-agent`).

### Preview
- `POST /api/preview/probe` (body: `{ url: string }`) → `PreviewProbeResult`
  Uses HEAD for a loopback URL. The browser handles preview navigation and redirects.

### Canvases
- `GET /api/canvases` → `{ canvases: CanvasSummary[] }`
- `POST /api/canvases` (body: `CreateCanvasRequest`) → `{ canvas: CanvasDocument }`
- `GET /api/canvases/:canvasId` → `{ canvas: CanvasDocument }`
- `PATCH /api/canvases/:canvasId` (body: `{ name?: string; workspaceDir?: string }`) → `{ canvas: CanvasDocument }`
- `DELETE /api/canvases/:canvasId` → `{ ok: true }` (stops any running nodes first)

### Nodes
- `POST /api/canvases/:canvasId/nodes` (body: `CreateNodeRequest`) → `{ node: CanvasNodeData; canvas: CanvasDocument }`
- `PATCH /api/canvases/:canvasId/nodes/:nodeId` (body: `UpdateNodeRequest`) → `{ node: CanvasNodeData; canvas: CanvasDocument }`
- `DELETE /api/canvases/:canvasId/nodes/:nodeId` → `{ ok: true; canvas: CanvasDocument }`
  **CRITICAL**: If node is currently running, immediately kills the entire child process tree (`taskkill /PID <pid> /T /F` on Windows) before removing the node and any connected edges!
- `POST /api/canvases/:canvasId/nodes/merge` (body: `MergeNodesRequest`) → `{ node: CanvasNodeData; canvas: CanvasDocument }`
  Merges `sourceNodeId` into `targetNodeId`: combines their `members` (deduping if needed or preserving both), switches `kind` to `'council'`, combines prompts cleanly, rewires edges from `sourceNodeId` onto `targetNodeId` (removing self-loops/duplicates), stops `sourceNodeId` if running, and deletes `sourceNodeId`.

### Edges
- `POST /api/canvases/:canvasId/edges` (body: `{ source: string; target: string }`) → `{ edge: CanvasEdgeData; canvas: CanvasDocument }`
  Rejects with `400` if adding the edge would create a cycle in the DAG or duplicate an existing edge or self-loop.
- `DELETE /api/canvases/:canvasId/edges/:edgeId` → `{ ok: true; canvas: CanvasDocument }`

### Execution & Steering
- `POST /api/canvases/:canvasId/run` (body?: `{ nodeIds?: string[] }`) → `{ ok: true; startedNodeIds: string[]; waitingNodeIds: string[] }`
  Runs the DAG. Ready nodes start in parallel. Downstream nodes receive structured `<upstream_context>`. Handoffs into Full mode, a higher permission level, or a different workspace require running the target node directly. Automatic rework uses the same permission check.
- `POST /api/canvases/:canvasId/stop` → `{ ok: true }` (kills all running processes on the canvas)
- `POST /api/canvases/:canvasId/nodes/:nodeId/run` → `{ ok: true }` (runs this node immediately, and when it finishes, triggers any ready downstream nodes!)
- `POST /api/canvases/:canvasId/nodes/:nodeId/stop` → `{ ok: true }` (kills this node's running process tree immediately)
- `POST /api/canvases/:canvasId/nodes/:nodeId/chat` (body: `SendNodeChatRequest`) → `{ ok: true }`
  Sends a follow-up user message inside an open Node Thread View (supports `@targetMemberId` in Council nodes so the user can steer a specific model or broadcast to all members in the group chat!).

## WebSocket (`ws://localhost:4174/ws`)
Server broadcasts `ServerWsEvent` JSON frames (defined in `shared/types.ts`) to all connected clients:
- `canvas:updated`
- `node:status`
- `node:message`
- `node:chunk`
- `edge:active`
