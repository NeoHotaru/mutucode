import { Marked } from 'marked';

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

let currentRenderCwd: string | undefined;

function resolveImageSrc(rawHref: string): string | null {
  const href = rawHref.trim();
  if (!href) return null;
  if (/^\/api\/media\?/i.test(href)) return href;
  if (/^https?:\/\//i.test(href)) return href;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,/i.test(href)) return href;

  // Local absolute paths (Windows C:\..., POSIX /...) or file:/// or workspace-relative raster image paths
  if (/\.svg(?:[?#].*)?$/i.test(href)) return null;
  const isLocalImage =
    /^(?:file:\/\/\/|[a-zA-Z]:[\\/]|\/|\.\.?[\\/])/.test(href) ||
    /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i.test(href);
  if (isLocalImage) {
    const cwdParam = currentRenderCwd ? `&cwd=${encodeURIComponent(currentRenderCwd)}` : '';
    return `/api/media?path=${encodeURIComponent(href)}${cwdParam}`;
  }
  return null;
}

/** Agent output is untrusted: raw HTML is shown as text, links open outside the app, local raster images proxy safely via /api/media. */
const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html(token) {
      return escapeHtml(token.text);
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      // Never allow untrusted model markdown to craft clickable same-origin /api/* links
      const safe = /^(https?:|mailto:|#)/i.test(href) ? href : '#';
      const t = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(safe)}"${t} target="_blank" rel="noreferrer noopener">${text}</a>`;
    },
    image({ href, title, text }) {
      const src = resolveImageSrc(href ?? '');
      if (!src) return escapeHtml(text || href || '');
      const alt = escapeHtml(text || title || 'Image');
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      const safeSrc = escapeHtml(src);
      return `<figure class="md-figure"><img src="${safeSrc}" alt="${alt}"${titleAttr} loading="lazy" /></figure>`;
    },
    code({ text, lang }) {
      const language = (lang ?? '').trim().split(/\s+/)[0];
      const label = language ? `<span class="md-code-lang">${escapeHtml(language)}</span>` : '';
      return `<div class="md-code">${label}<pre><code>${escapeHtml(text)}</code></pre></div>`;
    },
  },
});

const cache = new Map<string, string>();
const DELEGATE_RE = /<delegate\s+(?:to|target)=["']([^"']+)["']\s*>([\s\S]*?)<\/delegate>/gi;
const REWORK_RE = /<rework(?:\s+(?:to|target)=["']([^"']+)["'])?\s*>([\s\S]*?)<\/rework>/gi;

export function renderMarkdown(src: string, cwd?: string): string {
  const key = `${cwd ?? ''}::${src}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let html: string;
  try {
    currentRenderCwd = cwd;
    // Extract <delegate> and <rework> protocol blocks into structured cards
    const cards: string[] = [];
    let preprocessed = src.replace(DELEGATE_RE, (_full, target: string, body: string) => {
      const idx = cards.length;
      const bodyHtml = md.parse(body.trim(), { async: false }) as string;
      cards.push(
        `<div class="md-delegate"><div class="md-delegate-head">↳ ${escapeHtml(target.trim())}</div><div class="md-delegate-body">${bodyHtml}</div></div>`,
      );
      return `\n\n@@NM_CARD_${idx}@@\n\n`;
    });
    preprocessed = preprocessed.replace(REWORK_RE, (_full, target: string | undefined, body: string) => {
      const idx = cards.length;
      const bodyHtml = md.parse(body.trim(), { async: false }) as string;
      const label = target?.trim() ? `↩ Rework → ${escapeHtml(target.trim())}` : '↩ Rework requested';
      cards.push(
        `<div class="md-rework"><div class="md-rework-head">${label}</div><div class="md-rework-body">${bodyHtml}</div></div>`,
      );
      return `\n\n@@NM_CARD_${idx}@@\n\n`;
    });
    html = md.parse(preprocessed, { async: false }) as string;
    for (let i = 0; i < cards.length; i += 1) {
      html = html.replace(new RegExp(`<p>@@NM_CARD_${i}@@</p>|@@NM_CARD_${i}@@`, 'g'), cards[i]);
    }
  } catch {
    html = `<p>${escapeHtml(src)}</p>`;
  } finally {
    currentRenderCwd = undefined;
  }
  if (cache.size > 400) cache.clear();
  cache.set(key, html);
  return html;
}
