import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Router, type Request, type Response } from 'express';
import { ALL_PROVIDER_IDS, type AgentMember, type AppSettings, type CanvasDocument, type CouncilMode, type NodeKind, type PermissionMode, type ProviderId } from '../../shared/types';
import { saveCanvasAttachment, validateCanvasAttachments } from './attachments';
import { ApiError, DagEngine } from './dagEngine';
import { CliAgentDriver, clearProviderCache, detectProviders, resolveProviderBinary } from './drivers';
import { probeOpenAiModels } from './drivers/deepseek';
import { formatDiagnosticMarkdown, getProviderDiagnostic } from './drivers/diagnostics';
import { getProviderApiConfig, setProviderApiConfig } from './drivers/secrets';
import { cancelProviderJob, listProviderJobs, startProviderInstall, startProviderLogin, submitProviderLoginInput } from './drivers/setup';
import { discoverExtensions } from './extensions';
import { SettingsStore } from './settings';
import {
  browseFilesystem,
  detectLocalDevPorts,
  getWorkspaceChanges,
  getWorkspaceDiff,
  listWorkspaceFiles,
  openInLocalEditor,
  pickNativeFolder,
  probePreviewUrl,
  readWorkspaceFile,
  resolveSafeImagePath,
  revertWorkspaceFile,
} from './workspace';

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'Expected a JSON object.');
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new ApiError(400, `${field} must be a string.`);
  return value;
}

function nonempty(value: unknown, field: string): string {
  const result = string(value, field);
  if (!result.trim()) throw new ApiError(400, `${field} must contain text.`);
  return result;
}

function options<T extends string>(values: readonly T[]) {
  return (value: unknown, field: string): T => {
    if (!values.some((option) => option === value)) throw new ApiError(400, `${field} must be one of ${values.join(', ')}.`);
    return value as T;
  };
}

function hasWorktree(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new ApiError(400, `${field} must be a boolean.`);
  return value;
}

function rounds(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 6) {
    throw new ApiError(400, `${field} must be an integer between 1 and 6.`);
  }
  return value;
}

function position(value: unknown, field: string): { x: number; y: number } {
  const { x, y } = object(value);
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new ApiError(400, `${field} must contain finite x and y coordinates.`);
  }
  return { x, y };
}

function safeCliIdentifier(value: unknown, field: string, pattern = /^[A-Za-z0-9][A-Za-z0-9._:/#@-]{0,199}$/): string {
  const result = nonempty(value, field).trim();
  if (!pattern.test(result)) {
    throw new ApiError(400, `${field} contains unsupported characters.`);
  }
  return result;
}

function members(value: unknown, field: string): AgentMember[] {
  if (!Array.isArray(value)) throw new ApiError(400, `${field} must be an array.`);
  const ids = new Set<string>();
  return value.map((item: unknown) => {
    const entry = object(item);
    const id = nonempty(entry.id, 'member.id');
    if (ids.has(id)) throw new ApiError(400, 'Member IDs must be unique within each node.');
    ids.add(id);
    return {
      id,
      provider: provider(entry.provider, 'member.provider'),
      model: safeCliIdentifier(entry.model, 'member.model'),
      label: nonempty(entry.label, 'member.label'),
      ...(entry.effort === undefined
        ? {}
        : { effort: safeCliIdentifier(entry.effort, 'member.effort', /^[A-Za-z0-9_-]{1,40}$/) }),
      ...(entry.sessionId === undefined
        ? {}
        : { sessionId: safeCliIdentifier(entry.sessionId, 'member.sessionId') }),
    };
  });
}

function identifiers(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new ApiError(400, `${field} must be an array.`);
  return value.map((item: unknown) => nonempty(item, field));
}

type Fields = Record<string, (value: unknown, field: string) => unknown>;

function optional<S extends Fields>(body: Record<string, unknown>, schema: S): Partial<{ [K in keyof S]: ReturnType<S[K]> }> {
  return Object.fromEntries(Object.entries(schema).filter(([key]) => body[key] !== undefined)
    .map(([key, parse]) => [key, parse(body[key], key)])) as Partial<{ [K in keyof S]: ReturnType<S[K]> }>;
}

const provider = options<ProviderId>(ALL_PROVIDER_IDS);
const kind = options<NodeKind>(['blank', 'agent', 'council']);
const councilMode = options<CouncilMode>(['debate', 'relay']);
const permissionMode = options<PermissionMode>(['plan', 'workspace', 'full']);
const canvasFields = { name: nonempty, workspaceDir: nonempty, autoCascade: hasWorktree };
const nodeFields = {
  kind,
  title: nonempty,
  members,
  prompt: string,
  useWorktree: hasWorktree,
  permissionMode,
  manualTrigger: hasWorktree,
};
const councilFields = { councilRounds: rounds, councilMode };

type CanvasRequest = Request<{ canvasId: string; nodeId: string; edgeId: string; queuedId: string }>;
type CanvasHandler = (canvas: CanvasDocument, req: CanvasRequest, res: Response) => void | Promise<void>;

export function createApi(engine: DagEngine, settings?: SettingsStore): Router {
  const api = Router();
  const queues = new Map<string, Promise<void>>();
  const store = engine.store;
  const settingsStore = settings ?? new SettingsStore(store.dataDir, process.cwd());
  const root = '/canvases/:canvasId';
  const nodes = `${root}/nodes`;
  const nodeRoute = `${nodes}/:nodeId`;
  const edges = `${root}/edges`;
  const json = (req: Request) => req.body === undefined ? {} : object(req.body);

  // Serialize mutations so a second request cannot start a node while its worktree is being removed.
  const mutate = (handler: CanvasHandler) => async (req: CanvasRequest, res: Response) => {
    const { canvasId } = req.params;
    const result = (queues.get(canvasId) ?? Promise.resolve()).then(() => handler(engine.canvas(canvasId), req, res));
    const queued = result.then(() => {}, () => {});
    queues.set(canvasId, queued);
    try {
      await result;
    } finally {
      if (queues.get(canvasId) === queued) queues.delete(canvasId);
    }
  };

  // Global settings & local filesystem browser
  api.get('/settings', (_req, res) => {
    res.json({ settings: settingsStore.get() });
  });
  api.patch('/settings', (req, res) => {
    const patchBody = json(req) as Partial<AppSettings>;
    const updated = settingsStore.update(patchBody);
    const syncRounds = patchBody.defaultCouncilRounds !== undefined;
    const syncMode = patchBody.defaultCouncilMode !== undefined;
    if (syncRounds || syncMode) {
      for (const canvas of store.documents()) {
        let changed = false;
        for (const node of canvas.nodes) {
          if (node.status === 'running' || node.status === 'waiting') continue;
          if (syncRounds && node.councilRounds !== updated.defaultCouncilRounds) {
            node.councilRounds = updated.defaultCouncilRounds;
            changed = true;
          }
          if (syncMode && node.councilMode !== updated.defaultCouncilMode) {
            node.councilMode = updated.defaultCouncilMode;
            changed = true;
          }
        }
        if (changed) engine.publish(canvas);
      }
    }
    res.json({ settings: updated });
  });
  api.post('/settings/reset', (_req, res) => {
    res.json({ settings: settingsStore.reset() });
  });
  api.post('/settings/clear-provider-cache', async (_req, res) => {
    clearProviderCache();
    const providers = await detectProviders(true, (updated) => {
      engine.broadcast({ type: 'providers:updated', providers: updated });
    });
    res.json({ providers });
  });
  api.get('/fs/list', async (req, res) => {
    const target = typeof req.query.path === 'string' ? req.query.path : undefined;
    res.json(await browseFilesystem(target));
  });
  api.post('/fs/pick-native', async (req, res) => {
    const body = json(req);
    const initialDir = typeof body.initialDir === 'string' ? body.initialDir : undefined;
    try {
      const picked = await pickNativeFolder(initialDir);
      res.json({ path: picked });
    } catch (err) {
      throw new ApiError(500, err instanceof Error ? err.message : 'Unable to open folder dialog.');
    }
  });
  api.get('/preview/ports', async (_req, res) => {
    res.json({ ports: await detectLocalDevPorts() });
  });
  api.post('/preview/probe', async (req, res) => {
    const url = nonempty(json(req).url, 'url').trim();
    res.json(await probePreviewUrl(url));
  });
  api.get('/extensions', (req, res) => {
    const workspaceDir = typeof req.query.workspaceDir === 'string' && req.query.workspaceDir.trim()
      ? req.query.workspaceDir.trim()
      : settingsStore.get().defaultWorkspaceDir;
    res.json(discoverExtensions(workspaceDir));
  });
  api.get('/media', async (req, res) => {
    const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
    const baseCwd = typeof req.query.cwd === 'string' && req.query.cwd.trim() ? req.query.cwd.trim() : undefined;
    if (!rawPath) throw new ApiError(400, 'path query parameter is required.');
    const allowedRoots = [
      store.dataDir,
      settingsStore.get().defaultWorkspaceDir,
      ...settingsStore.get().recentWorkspaces,
      ...store.documents().flatMap((c) => [
        c.workspaceDir,
        ...c.nodes.flatMap((n) => [n.cwd, n.worktreePath].filter((x): x is string => Boolean(x))),
      ]),
    ].filter(Boolean);
    const resolved = resolveSafeImagePath(rawPath, allowedRoots, baseCwd);
    if (!resolved) throw new ApiError(404, 'Image not found or outside allowed workspace/media directories.');
    res.setHeader('Content-Type', resolved.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'private, max-age=300');
    await pipeline(createReadStream(resolved.absPath), res);
  });

  api.get('/providers', async (req, res) => {
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    const providers = await detectProviders(force, (updated) => {
      engine.broadcast({ type: 'providers:updated', providers: updated });
    });
    res.json({ providers });
  });
  api.get('/providers/jobs', (_req, res) => {
    res.json({ jobs: listProviderJobs() });
  });
  api.post('/providers/:providerId/install', (req, res) => {
    const pid = provider(req.params.providerId, 'providerId');
    const body = json(req);
    const update = body.update === true;
    const binaryPath = resolveProviderBinary(pid);
    const job = startProviderInstall(pid, { binaryPath, update }, async () => {
      clearProviderCache();
      const updated = await detectProviders(true);
      engine.broadcast({ type: 'providers:updated', providers: updated });
    });
    res.json({ ok: true, job });
  });
  api.post('/providers/:providerId/login', async (req, res) => {
    const pid = provider(req.params.providerId, 'providerId');
    const binaryPath = resolveProviderBinary(pid);
    if (!binaryPath) {
      throw new ApiError(400, `${pid} CLI is not installed yet. Install it first.`);
    }
    const job = await startProviderLogin(pid, binaryPath, async () => {
      clearProviderCache();
      const updated = await detectProviders(true);
      engine.broadcast({ type: 'providers:updated', providers: updated });
    });
    res.json({ ok: true, job });
  });
  api.post('/providers/:providerId/login/input', async (req, res) => {
    const pid = provider(req.params.providerId, 'providerId');
    const body = json(req);
    const input = nonempty(body.input, 'input');
    try {
      const job = await submitProviderLoginInput(pid, input);
      res.json({ ok: true, job });
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Unable to submit authorization code.');
    }
  });
  api.post('/providers/:providerId/cancel', async (req, res) => {
    const pid = provider(req.params.providerId, 'providerId');
    await cancelProviderJob(pid);
    res.json({ ok: true });
  });
  api.post('/providers/:providerId/api-config', async (req, res) => {
    const pid = provider(req.params.providerId, 'providerId');
    const body = json(req);
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey : undefined;
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl : undefined;
    const clearKey = body.clearKey === true;
    const testConnection = body.test === true;
    let info;
    try {
      info = setProviderApiConfig(pid, { apiKey, baseUrl, clearKey });
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Invalid API configuration.');
    }
    let testResult: { ok: boolean; modelCount?: number; error?: string } | undefined;
    if (testConnection) {
      const cfg = getProviderApiConfig(pid);
      if (!cfg.apiKey) {
        testResult = { ok: false, error: 'API key is not set.' };
      } else {
        try {
          const models = await probeOpenAiModels(cfg.baseUrl, cfg.apiKey);
          testResult = { ok: true, modelCount: models.length };
        } catch (err) {
          testResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    }
    clearProviderCache();
    const providers = await detectProviders(true);
    engine.broadcast({ type: 'providers:updated', providers });
    res.json({ ok: true, info, ...(testResult ? { testResult } : {}), providers });
  });
  api.get('/providers/:providerId/diagnostics', (req, res) => {
    const pid = provider(req.params.providerId, 'providerId');
    const diagnostic = getProviderDiagnostic(pid);
    res.json({
      diagnostic,
      markdown: diagnostic ? formatDiagnosticMarkdown(diagnostic) : '',
    });
  });
  api.post('/providers/:providerId/smoke-test', async (req, res) => {
    const pid = provider(req.params.providerId, 'providerId');
    const body = json(req);
    const providers = await detectProviders(false);
    const prov = providers.find((p) => p.id === pid);
    const model =
      (typeof body.model === 'string' && body.model.trim()) ||
      prov?.defaultModel ||
      prov?.models[0]?.id ||
      '';
    const effort =
      (typeof body.effort === 'string' && body.effort.trim()) ||
      prov?.defaultEffort ||
      undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Smoke test timed out after 30s.')), 30_000);
    timer.unref();
    let streamed = '';
    try {
      const driver = new CliAgentDriver();
      const result = await driver.run({
        member: { id: `smoke-${pid}`, provider: pid, model, effort, label: prov?.displayName ?? pid },
        cwd: settingsStore.get().defaultWorkspaceDir,
        prompt: 'Reply with only the word OK.',
        permissionMode: 'plan',
        signal: controller.signal,
        onDelta: (d) => { streamed += d; },
      });
      const diagnostic = getProviderDiagnostic(pid);
      res.json({
        ok: true,
        output: (result.output ?? streamed).trim().slice(0, 400),
        diagnostic,
        markdown: diagnostic ? formatDiagnosticMarkdown(diagnostic) : '',
      });
    } catch (err) {
      const diagnostic = getProviderDiagnostic(pid);
      res.json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        diagnostic,
        markdown: diagnostic ? formatDiagnosticMarkdown(diagnostic) : '',
      });
    } finally {
      clearTimeout(timer);
    }
  });
  api.get('/canvases', (_req, res) => { res.json({ canvases: store.summaries() }); });
  api.post('/canvases', (req, res) => {
    const reqFields = optional(json(req), canvasFields);
    if (!reqFields.workspaceDir) {
      reqFields.workspaceDir = settingsStore.get().defaultWorkspaceDir;
    }
    const canvas = store.create(reqFields);
    settingsStore.recordWorkspace(canvas.workspaceDir);
    engine.publish(canvas);
    res.status(201).json({ canvas });
  });
  api.get(root, (req, res) => { res.json({ canvas: engine.canvas(req.params.canvasId) }); });
  api.patch(root, mutate((canvas, req, res) => {
    const request = optional(json(req), canvasFields);
    engine.updateCanvas(canvas, request);
    if (request.workspaceDir) settingsStore.recordWorkspace(canvas.workspaceDir);
    res.json({ canvas });
  }));
  api.delete(root, mutate(async (canvas, _req, res) => {
    await engine.deleteCanvas(canvas);
    res.json({ ok: true });
  }));

  // Workspace inspector: live git changes, file diffs, file browser & preview
  const resolveCwd = (req: CanvasRequest): string => {
    const canvas = engine.canvas(req.params.canvasId);
    const nodeId = typeof req.query.nodeId === 'string' ? req.query.nodeId : '';
    if (nodeId) {
      const node = canvas.nodes.find((n) => n.id === nodeId);
      if (node) return (node.useWorktree && node.worktreePath) || node.cwd || canvas.workspaceDir;
    }
    return canvas.workspaceDir;
  };
  api.get(`${root}/workspace/changes`, async (req: CanvasRequest, res) => {
    res.json(await getWorkspaceChanges(resolveCwd(req)));
  });
  api.get(`${root}/workspace/diff`, async (req: CanvasRequest, res) => {
    const file = typeof req.query.file === 'string' ? req.query.file : '';
    if (!file) throw new ApiError(400, 'file query parameter is required.');
    try {
      res.json(await getWorkspaceDiff(resolveCwd(req), file));
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Unable to read diff.');
    }
  });
  api.get(`${root}/workspace/files`, async (req: CanvasRequest, res) => {
    const dir = typeof req.query.dir === 'string' ? req.query.dir : '';
    try {
      res.json(await listWorkspaceFiles(resolveCwd(req), dir));
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Unable to list directory.');
    }
  });
  api.get(`${root}/workspace/file`, async (req: CanvasRequest, res) => {
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!filePath) throw new ApiError(400, 'path query parameter is required.');
    try {
      res.json(await readWorkspaceFile(resolveCwd(req), filePath));
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Unable to read file.');
    }
  });
  api.post(`${root}/workspace/revert`, async (req: CanvasRequest, res) => {
    const body = json(req);
    const file = nonempty(body.file, 'file');
    try {
      await revertWorkspaceFile(resolveCwd(req), file);
      res.json({ ok: true });
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Unable to revert file.');
    }
  });
  api.post(`${root}/workspace/open-editor`, async (req: CanvasRequest, res) => {
    const body = json(req);
    const file = typeof body.file === 'string' && body.file.trim() ? body.file.trim() : undefined;
    try {
      const result = await openInLocalEditor(resolveCwd(req), file, settingsStore.get().preferredEditor);
      res.json({ ok: true, ...result });
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Unable to open in local editor.');
    }
  });

  api.post(`${root}/attachments`, mutate((canvas, req, res) => {
    const input = json(req);
    const name = nonempty(input.name, 'name');
    const dataBase64 = string(input.dataBase64, 'dataBase64');
    const mimeType = input.mimeType === undefined ? undefined : string(input.mimeType, 'mimeType');
    try {
      const attachment = saveCanvasAttachment(store.dataDir, canvas.id, { name, mimeType, dataBase64 });
      res.status(201).json({ attachment });
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Unable to save attachment.');
    }
  }));

  api.post(nodes, mutate((canvas, req, res) => {
    const input = json(req);
    const node = engine.addNode(canvas, { ...optional(input, nodeFields), position: position(input.position, 'position') });
    res.status(201).json({ node, canvas });
  }));
  api.post(`${nodes}/merge`, mutate(async (canvas, req, res) => {
    const input = json(req);
    const node = await engine.mergeNodes(canvas, {
      ...optional(input, { title: nonempty, prompt: string, ...councilFields }),
      sourceNodeId: nonempty(input.sourceNodeId, 'sourceNodeId'),
      targetNodeId: nonempty(input.targetNodeId, 'targetNodeId'),
    });
    res.json({ node, canvas });
  }));
  api.patch(nodeRoute, mutate((canvas, req, res) => {
    const node = engine.node(canvas, req.params.nodeId);
    const input = json(req);
    let promptAttachments: ReturnType<typeof validateCanvasAttachments> | undefined;
    if (input.promptAttachments !== undefined) {
      try {
        promptAttachments = validateCanvasAttachments(store.dataDir, canvas.id, input.promptAttachments);
      } catch (err) {
        throw new ApiError(400, err instanceof Error ? err.message : 'Invalid promptAttachments.');
      }
    }
    engine.updateNode(canvas, node, {
      ...optional(input, { ...nodeFields, ...councilFields, cwd: string, position }),
      ...(promptAttachments !== undefined ? { promptAttachments } : {}),
    });
    res.json({ node, canvas });
  }));
  api.delete(nodeRoute, mutate(async (canvas, req, res) => {
    await engine.deleteNode(canvas, engine.node(canvas, req.params.nodeId));
    res.json({ ok: true, canvas });
  }));

  api.post(edges, mutate((canvas, req, res) => {
    const { source, target } = json(req);
    const edge = engine.addEdge(canvas, nonempty(source, 'source'), nonempty(target, 'target'));
    res.status(201).json({ edge, canvas });
  }));
  api.delete(`${edges}/:edgeId`, mutate((canvas, req, res) => {
    engine.deleteEdge(canvas, req.params.edgeId);
    res.json({ ok: true, canvas });
  }));

  api.post(`${root}/run`, mutate((canvas, req, res) => {
    const { nodeIds } = optional(json(req), { nodeIds: identifiers });
    res.json({ ok: true, ...engine.runCanvas(canvas, nodeIds) });
  }));
  api.post(`${root}/stop`, mutate(async (canvas, _req, res) => {
    await engine.stopCanvas(canvas);
    res.json({ ok: true });
  }));
  api.post(`${root}/approve-all`, mutate((canvas, _req, res) => {
    const result = engine.approveAll(canvas);
    res.json({ ok: true, ...result });
  }));
  api.post(`${nodeRoute}/run`, mutate((canvas, req, res) => {
    const body = json(req);
    const fresh = body.fresh === true;
    engine.runNode(canvas, engine.node(canvas, req.params.nodeId), fresh ? { fresh: true } : undefined);
    res.json({ ok: true });
  }));
  api.post(`${nodeRoute}/approve`, mutate((canvas, req, res) => {
    const result = engine.approveNode(canvas, engine.node(canvas, req.params.nodeId));
    res.json({ ok: true, ...result });
  }));
  api.post(`${nodeRoute}/rework`, mutate((canvas, req, res) => {
    const input = json(req);
    const opts = optional(input, { parentNodeId: nonempty, reason: nonempty });
    const result = engine.reworkNode(canvas, engine.node(canvas, req.params.nodeId), opts);
    res.json({ ok: true, ...result });
  }));
  api.post(`${nodeRoute}/stop`, mutate(async (canvas, req, res) => {
    await engine.stopNode(canvas, engine.node(canvas, req.params.nodeId));
    res.json({ ok: true });
  }));
  api.post(`${nodeRoute}/chat`, mutate(async (canvas, req, res) => {
    const input = json(req);
    const mode =
      input.mode === 'queue' || input.mode === 'steer' || input.mode === 'auto'
        ? input.mode
        : undefined;
    let attachments: ReturnType<typeof validateCanvasAttachments> | undefined;
    if (input.attachments !== undefined) {
      try {
        attachments = validateCanvasAttachments(store.dataDir, canvas.id, input.attachments);
      } catch (err) {
        throw new ApiError(400, err instanceof Error ? err.message : 'Invalid attachments.');
      }
    }
    const rawMessage = input.message === undefined ? '' : string(input.message, 'message');
    if (!rawMessage.trim() && (!attachments || attachments.length === 0)) {
      throw new ApiError(400, 'message must contain text or at least one attachment.');
    }
    const result = await engine.chat(canvas, engine.node(canvas, req.params.nodeId), {
      ...optional(input, { targetMemberId: nonempty }),
      message: rawMessage,
      ...(attachments?.length ? { attachments } : {}),
      ...(mode ? { mode } : {}),
    });
    res.json({ ok: true, ...result });
  }));
  api.delete(`${nodeRoute}/queue/:queuedId`, mutate((canvas, req, res) => {
    engine.cancelQueuedMessage(canvas, engine.node(canvas, req.params.nodeId), req.params.queuedId);
    res.json({ ok: true, canvas });
  }));
  api.post(`${nodeRoute}/queue/:queuedId/steer`, mutate(async (canvas, req, res) => {
    await engine.promoteQueuedMessage(canvas, engine.node(canvas, req.params.nodeId), req.params.queuedId);
    res.json({ ok: true });
  }));
  return api;
}
