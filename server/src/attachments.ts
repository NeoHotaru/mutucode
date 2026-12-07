import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve, sep } from 'node:path';
import type { AttachmentKind, MessageAttachment } from '../../shared/types';

export const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024; // 12 MiB per file
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const MAX_INLINE_TEXT_CHARS = 24_000;
export const MAX_TOTAL_INLINE_TEXT_CHARS = 48_000;

// Raster images safe for /api/media rendering (SVG is treated as 'text', never active raster media).
const RASTER_IMAGE_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

const RASTER_MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
};

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.mdx', '.rst', '.org',
  '.json', '.jsonc', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env',
  '.xml', '.html', '.htm', '.css', '.scss', '.sass', '.less', '.svg',
  '.csv', '.tsv', '.log', '.diff', '.patch', '.sql', '.graphql', '.gql', '.prisma',
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.pyi', '.rb', '.php', '.go', '.rs', '.java', '.kt', '.kts', '.scala', '.swift',
  '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.cs', '.fs', '.lua', '.r', '.m', '.dart', '.zig',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
  '.dockerfile', '.makefile', '.gitignore', '.gitattributes', '.editorconfig', '.npmrc',
]);

const TEXT_FILENAMES = new Set([
  'dockerfile', 'makefile', 'rakefile', 'gemfile', 'procfile', 'license', 'readme', 'changelog',
]);

function safeCanvasSegment(canvasId: string): string {
  const cleaned = canvasId.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid canvas identifier.');
  }
  return cleaned;
}

export function canvasUploadsDir(dataDir: string, canvasId: string): string {
  return join(resolve(dataDir), 'uploads', safeCanvasSegment(canvasId));
}

function sanitizeFileName(rawName: string, mimeType?: string): string {
  // Strip path separators, control chars, commas (Codex -i splits on ','), and Windows .cmd metacharacters.
  const base = basename(rawName.replace(/\\/g, '/'))
    .replace(/[\x00-\x1f<>:"/\\|?*,&%^!;`()]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  let safe = base || 'attachment';
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe)) {
    safe = `file_${safe}`;
  }
  const existingExt = extname(safe).toLowerCase();
  const inferredExt = !existingExt && mimeType ? RASTER_MIME_TO_EXT[mimeType.toLowerCase()] ?? '' : '';
  if (inferredExt) safe = `${safe}${inferredExt}`;
  if (safe.length > 100) {
    const ext = extname(safe).slice(0, 16);
    safe = `${safe.slice(0, 100 - ext.length)}${ext}`;
  }
  return safe;
}

function detectRasterImageMagic(buf: Buffer): string | undefined {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') return 'image/avif';
  }
  return undefined;
}

function isProbablyUtf8Text(buf: Buffer): boolean {
  if (buf.length === 0) return true;
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function classifyAttachment(name: string, mimeType: string, buf: Buffer): { kind: AttachmentKind; mimeType: string } {
  const ext = extname(name).toLowerCase();
  const normalizedMime = mimeType.split(';', 1)[0].trim().toLowerCase();
  const rasterMime = RASTER_IMAGE_EXT[ext];
  const magicMime = detectRasterImageMagic(buf);
  if (rasterMime && normalizedMime !== 'image/svg+xml' && magicMime) {
    return { kind: 'image', mimeType: magicMime };
  }
  if (
    TEXT_EXTENSIONS.has(ext) ||
    TEXT_FILENAMES.has(name.toLowerCase()) ||
    normalizedMime.startsWith('text/') ||
    normalizedMime === 'application/json' ||
    normalizedMime === 'application/xml' ||
    normalizedMime === 'application/javascript' ||
    normalizedMime === 'application/typescript' ||
    normalizedMime === 'image/svg+xml' ||
    (buf.length <= 512 * 1024 && isProbablyUtf8Text(buf) && (!normalizedMime || normalizedMime === 'application/octet-stream' || Boolean(rasterMime)))
  ) {
    return { kind: 'text', mimeType: normalizedMime && !rasterMime ? normalizedMime : 'text/plain' };
  }
  return { kind: 'file', mimeType: normalizedMime && !rasterMime ? normalizedMime : 'application/octet-stream' };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function isInsideDir(rootDir: string, candidate: string): boolean {
  const prefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  return candidate === rootDir || candidate.startsWith(prefix);
}

/**
 * Persist a base64-encoded user upload safely under `<dataDir>/uploads/<canvasId>/`.
 */
export function saveCanvasAttachment(
  dataDir: string,
  canvasId: string,
  input: { name: string; mimeType?: string; dataBase64: string },
): MessageAttachment {
  const rawBase64 = input.dataBase64.includes(',') && input.dataBase64.startsWith('data:')
    ? input.dataBase64.slice(input.dataBase64.indexOf(',') + 1)
    : input.dataBase64;
  const cleanB64 = rawBase64.replace(/\s+/g, '');
  if (!cleanB64 && input.dataBase64.trim() !== '') {
    throw new Error('Attachment payload is invalid.');
  }
  // Pre-check decoded byte size before allocating full buffer
  const approxBytes = Math.floor((cleanB64.length * 3) / 4);
  if (approxBytes > MAX_ATTACHMENT_BYTES + 1024) {
    throw new Error(`Attachment exceeds the ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB limit.`);
  }
  if (cleanB64.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanB64)) {
    throw new Error('Attachment payload is not valid base64.');
  }
  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Attachment exceeds the ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB limit.`);
  }

  const id = randomUUID().replace(/-/g, '').slice(0, 12);
  const safeName = sanitizeFileName(input.name || 'attachment', input.mimeType);
  const { kind, mimeType } = classifyAttachment(safeName, input.mimeType ?? '', buf);

  const dir = canvasUploadsDir(dataDir, canvasId);
  mkdirSync(dir, { recursive: true });
  const absPath = join(dir, `${id}-${safeName}`);
  writeFileSync(absPath, buf, { mode: 0o600 });

  return {
    id,
    name: safeName,
    mimeType,
    size: buf.length,
    kind,
    path: absPath,
    ...(kind === 'image' ? { previewUrl: `/api/media?path=${encodeURIComponent(absPath)}` } : {}),
  };
}

/**
 * Strictly validate client-referenced attachments against `<dataDir>/uploads/<canvasId>`
 * so callers can never smuggle arbitrary local paths into agent prompts or CLI flags.
 */
export function validateCanvasAttachments(
  dataDir: string,
  canvasId: string,
  raw: unknown,
): MessageAttachment[] {
  if (!Array.isArray(raw)) {
    throw new Error('attachments must be an array.');
  }
  if (raw.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message.`);
  }
  if (raw.length === 0) return [];

  const uploadsRoot = canvasUploadsDir(dataDir, canvasId);
  if (!existsSync(uploadsRoot)) {
    throw new Error('Referenced attachment does not exist in this canvas.');
  }
  const realRoot = realpathSync.native(uploadsRoot);

  const verified: MessageAttachment[] = [];
  const seenPaths = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each attachment must be an object.');
    }
    const rec = item as Record<string, unknown>;
    const rawPath = typeof rec.path === 'string' ? rec.path.trim() : '';
    if (!rawPath || rawPath.includes('\0') || !existsSync(rawPath)) {
      throw new Error('Referenced attachment was not found.');
    }
    let realPath: string;
    let st;
    try {
      realPath = realpathSync.native(resolve(rawPath));
      st = statSync(realPath);
    } catch {
      throw new Error('Referenced attachment is unreadable.');
    }
    if (!st.isFile() || !isInsideDir(realRoot, realPath)) {
      throw new Error('Attachment path must stay inside this canvas upload directory.');
    }
    if (st.size > MAX_ATTACHMENT_BYTES) {
      throw new Error('Attachment exceeds maximum allowed size.');
    }
    if (seenPaths.has(realPath)) continue;
    seenPaths.add(realPath);

    const diskName = basename(realPath);
    const idMatch = diskName.match(/^([A-Za-z0-9]{12})-(.+)$/);
    const id = idMatch ? idMatch[1] : randomUUID().replace(/-/g, '').slice(0, 12);
    const trustedDiskDisplayName = idMatch ? idMatch[2] : diskName;
    // Classify strictly from the on-disk filename and file bytes (never trust client-resubmitted name/mimeType).
    const sampleBuf = st.size <= 512 * 1024 ? readFileSync(realPath) : readFileSync(realPath).subarray(0, 64);
    const { kind, mimeType } = classifyAttachment(trustedDiskDisplayName, '', sampleBuf);

    verified.push({
      id,
      name: trustedDiskDisplayName,
      mimeType,
      size: st.size,
      kind,
      path: realPath,
      ...(kind === 'image' ? { previewUrl: `/api/media?path=${encodeURIComponent(realPath)}` } : {}),
    });
  }
  return verified;
}

export function deleteCanvasAttachments(dataDir: string, canvasId: string): void {
  try {
    rmSync(canvasUploadsDir(dataDir, canvasId), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Build a structured `<attached_files>` block for agent prompts:
 * - Text/code/doc attachments are inlined (bounded) so EVERY provider (including sandboxed/API drivers) reads them reliably.
 * - Images & binary files include exact local paths + MIME + size so CLI/vision tools can inspect them directly.
 */
export function buildAttachmentsPromptBlock(attachments: MessageAttachment[] | undefined): string {
  if (!attachments || attachments.length === 0) return '';
  let remainingInlineBudget = MAX_TOTAL_INLINE_TEXT_CHARS;
  const sections: string[] = [];

  for (const att of attachments) {
    const attrs = `name="${xmlEscape(att.name)}" kind="${att.kind}" mime="${xmlEscape(att.mimeType)}" size="${formatSize(att.size)}" path="${xmlEscape(att.path)}"`;
    if (att.kind === 'text' && remainingInlineBudget > 256) {
      try {
        const raw = readFileSync(att.path, 'utf8');
        const cap = Math.min(MAX_INLINE_TEXT_CHARS, remainingInlineBudget);
        let body = raw;
        if (raw.length > cap) {
          const headLen = Math.floor(cap * 0.7);
          const tailLen = Math.max(0, cap - headLen - 96);
          body = `${raw.slice(0, headLen)}\n\n... [truncated ${raw.length - headLen - tailLen} chars — inspect full file at ${att.path}] ...\n\n${raw.slice(raw.length - tailLen)}`;
        }
        remainingInlineBudget = Math.max(0, remainingInlineBudget - body.length);
        sections.push(`<attachment ${attrs}>\n${xmlEscape(body)}\n</attachment>`);
        continue;
      } catch {
        // Fall through to metadata-only block if unreadable
      }
    }
    const hint =
      att.kind === 'image'
        ? 'Image file attached by the user. Inspect it via your image/vision input or file-reading tool if supported; if your environment cannot inspect images, state that clearly.'
        : 'Binary/document file attached by the user. Inspect it at the path above if your tools support this format.';
    sections.push(`<attachment ${attrs}>\n${hint}\n</attachment>`);
  }

  return `<attached_files count="${attachments.length}">\n${sections.join('\n')}\n</attached_files>`;
}
