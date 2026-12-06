import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CanvasDocument, CanvasSummary, CreateCanvasRequest } from '../../shared/types';

export const now = () => new Date().toISOString();

export class CanvasStore {
  private readonly canvases = new Map<string, CanvasDocument>();
  readonly filePath: string;

  constructor(readonly dataDir = process.env.NODEMESH_DATA_DIR ?? join(homedir(), '.nodemesh')) {
    mkdirSync(dataDir, { recursive: true });
    this.filePath = join(dataDir, 'canvases.json');
    let saved: CanvasDocument[];
    try {
      saved = JSON.parse(readFileSync(this.filePath, 'utf8')) as CanvasDocument[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.create({ name: 'Starter Canvas' });
      return;
    }

    let recovered = false;
    for (const canvas of saved) {
      for (const node of canvas.nodes) {
        if (node.status === 'running' || node.status === 'waiting') {
          node.status = 'stopped';
          node.finishedAt = now();
          canvas.updatedAt = node.finishedAt;
          recovered = true;
        }
        for (const message of node.messages) {
          if (message.streaming) {
            message.streaming = false;
            recovered = true;
          }
        }
      }
      this.canvases.set(canvas.id, canvas);
    }
    if (recovered) this.save();
  }

  get(id: string): CanvasDocument | undefined {
    return this.canvases.get(id);
  }

  documents(): CanvasDocument[] {
    return [...this.canvases.values()];
  }

  summaries(): CanvasSummary[] {
    return this.documents().map(({ id, name, workspaceDir, nodes, updatedAt }) => ({
      id, name, workspaceDir, updatedAt,
      nodeCount: nodes.length,
      runningCount: nodes.filter((node) => node.status === 'running').length,
    }));
  }

  create(request: CreateCanvasRequest): CanvasDocument {
    const time = now();
    const canvas: CanvasDocument = {
      id: randomUUID(),
      name: request.name ?? 'Untitled Canvas',
      workspaceDir: request.workspaceDir ?? process.cwd(),
      nodes: [],
      edges: [],
      createdAt: time,
      updatedAt: time,
    };
    this.canvases.set(canvas.id, canvas);
    this.save();
    return canvas;
  }

  delete(id: string): void {
    this.canvases.delete(id);
    this.save();
  }

  save(canvas?: CanvasDocument): void {
    if (canvas) canvas.updatedAt = now();
    const temporary = join(this.dataDir, `canvases.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, JSON.stringify(this.documents(), null, 2) + '\n', { mode: 0o600 });
      renameSync(temporary, this.filePath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
