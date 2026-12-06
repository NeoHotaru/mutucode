import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import { WebSocket, WebSocketServer } from 'ws';
import type { ServerWsEvent } from '../../shared/types';
import { createApi } from './api';
import { ApiError, DagEngine } from './dagEngine';
import { CliAgentDriver, type AgentDriver } from './drivers';
import { SettingsStore } from './settings';
import { CanvasStore } from './store';

export type { AgentDriver, AgentRunRequest, AgentRunResult } from './drivers';

export interface NodeMeshServerOptions {
  dataDir?: string;
  driver?: AgentDriver;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function localHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    const { hostname } = new URL(`http://${hostHeader}`);
    return LOOPBACK_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

function createAllowedOriginChecker(getServerPort: () => number | undefined) {
  const extraOrigins = new Set(
    (process.env.MUTUCODE_ALLOWED_ORIGINS ?? process.env.NODEMESH_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const uiPorts = new Set<string>(['4173', '4174']);
  if (process.env.PORT && /^\d+$/.test(process.env.PORT)) uiPorts.add(process.env.PORT);

  return (origin: string | undefined): boolean => {
    if (!origin) return true;
    if (extraOrigins.has(origin.toLowerCase())) return true;
    try {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol)) return false;
      if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false;
      const boundPort = getServerPort();
      const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      return uiPorts.has(port) || (boundPort !== undefined && port === String(boundPort));
    } catch {
      return false;
    }
  };
}

export function createNodeMeshServer(options: NodeMeshServerOptions = {}) {
  const app = express();
  const server = createServer(app);
  const getBoundPort = () => {
    const addr = server.address();
    return typeof addr === 'object' && addr ? addr.port : undefined;
  };
  const isAllowedOrigin = createAllowedOriginChecker(getBoundPort);
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: ({ origin, req }: { origin?: string; req: IncomingMessage }) =>
      isAllowedOrigin(origin) && localHost(req.headers.host),
  });
  wss.on('connection', (socket) => socket.on('error', () => socket.terminate()));
  const store = new CanvasStore(options.dataDir);
  const settings = new SettingsStore(store.dataDir, process.cwd());
  const broadcast = (event: ServerWsEvent) => {
    if (!wss.clients.size) return;
    const data = JSON.stringify(event);
    for (const socket of wss.clients) {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
    }
  };
  const engine = new DagEngine(store, options.driver ?? new CliAgentDriver(), broadcast, () => settings.get());

  app.disable('x-powered-by');
  app.use('/api', (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const secFetchSite = req.get('sec-fetch-site');
    if (secFetchSite === 'cross-site') {
      next(new ApiError(403, 'Cross-site requests to MutuCode are blocked.'));
      return;
    }
    const allowed = isAllowedOrigin(req.get('origin')) && localHost(req.get('host'));
    next(allowed ? undefined : new ApiError(403, 'Only MutuCode local UI origins can access this API.'));
  });
  app.use('/api', cors({
    origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
  }));
  app.use('/api', express.json({ limit: '8mb' }), createApi(engine, settings));
  app.use('/api', (_req, _res, next) => { next(new ApiError(404, 'Endpoint not found.')); });

  // Serve built frontend bundle when running in single-port production mode (`pnpm build && pnpm start`)
  const webDistDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  if (existsSync(join(webDistDir, 'index.html'))) {
    app.use(express.static(webDistDir));
    app.get(/^(?!\/api\/|\/ws$).*/, (_req, res) => {
      res.sendFile(join(webDistDir, 'index.html'));
    });
  }

  const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (res.headersSent) { next(error); return; }
    const status = error instanceof ApiError ? error.status
      : typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
        && error.status >= 400 && error.status <= 599 ? error.status : 500;
    res.status(status).json({ error: error instanceof Error ? error.message : 'Request failed.' });
  };
  app.use(handleError);

  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    return closing ??= (async () => {
      const httpClosed = new Promise<void>((resolve, reject) => {
        if (!server.listening) { resolve(); return; }
        server.close((error) => { if (error) reject(error); else resolve(); });
      });
      const wsClosed = new Promise<void>((resolve) => {
        for (const socket of wss.clients) socket.terminate();
        wss.close(() => resolve());
      });
      const results = await Promise.allSettled([httpClosed, wsClosed, engine.close()]);
      const error = results.find((result) => result.status === 'rejected');
      if (error) throw error.reason;
    })();
  }

  return { app, server, wss, engine, store, settings, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 4174);
  const instance = createNodeMeshServer();
  instance.server.listen(port, '127.0.0.1', () => {
    const address = instance.server.address();
    console.log(`MutuCode listening at http://localhost:${typeof address === 'object' && address ? address.port : port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void instance.close().catch((error: unknown) => {
        console.error(error);
        process.exitCode = 1;
      });
    });
  }
}
