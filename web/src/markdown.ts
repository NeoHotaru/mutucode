import { Marked } from 'marked';

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

let currentRenderCwd: string | undefined;
let currentCards: { prefix: string; html: string[] } | undefined;

export function resolveImageSrc(rawHref: string, cwd?: string): string | null {
  const href = rawHref.trim();
  if (!href) return null;
  if (href.startsWith('/api/media?')) return href;
  if (/^https?:/i.test(href)) return null;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,/i.test(href)) return href;

  // Local absolute paths (Windows C:\..., POSIX /...) or file:/// or workspace-relative raster image paths
  if (/\.svg(?:[?#].*)?$/i.test(href)) return null;
  const isLocalImage =
    /^(?:file:\/\/\/|[a-zA-Z]:[\\/]|\/|\.\.?[\\/])/.test(href) ||
    /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i.test(href);
  if (isLocalImage) {
    const cwdParam = cwd ? `&cwd=${encodeURIComponent(cwd)}` : '';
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
    paragraph({ text }) {
      if (currentCards && text.startsWith(currentCards.prefix)) {
        const suffix = /^(\d+)@@$/.exec(text.slice(currentCards.prefix.length));
        const card = suffix && currentCards.html[Number(suffix[1])];
        if (card) return card;
      }
      return false;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      // Never allow untrusted model markdown to craft clickable same-origin /api/* links
      const safe = /^(https?:|mailto:|#)/i.test(href) ? href : '#';
      const t = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(safe)}"${t} target="_blank" rel="noreferrer noopener">${text}</a>`;
    },
    image({ href, title, text }) {
      const src = resolveImageSrc(href, currentRenderCwd);
      if (!src) {
        const label = escapeHtml(text || href);
        return /^https?:\/\//i.test(href)
          ? `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${label}</a>`
          : label;
      }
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
    let prefix = '@@NM_CARD_';
    while (src.includes(prefix)) prefix = prefix.replace('_', '__');
    let preprocessed = src.replace(DELEGATE_RE, (_full, target: string, body: string) => {
      const idx = cards.length;
      const bodyHtml = md.parse(body.trim(), { async: false }) as string;
      cards.push(
        `<div class="md-delegate"><div class="md-delegate-head">↳ ${escapeHtml(target.trim())}</div><div class="md-delegate-body">${bodyHtml}</div></div>`,
      );
      return `\n\n${prefix}${idx}@@\n\n`;
    });
    preprocessed = preprocessed.replace(REWORK_RE, (_full, target: string | undefined, body: string) => {
      const idx = cards.length;
      const bodyHtml = md.parse(body.trim(), { async: false }) as string;
      const label = target?.trim() ? `↩ Rework → ${escapeHtml(target.trim())}` : '↩ Rework requested';
      cards.push(
        `<div class="md-rework"><div class="md-rework-head">${label}</div><div class="md-rework-body">${bodyHtml}</div></div>`,
      );
      return `\n\n${prefix}${idx}@@\n\n`;
    });
    currentCards = { prefix, html: cards };
    html = md.parse(preprocessed, { async: false }) as string;
  } catch {
    html = `<p>${escapeHtml(src)}</p>`;
  } finally {
    currentRenderCwd = undefined;
    currentCards = undefined;
  }
  if (cache.size > 400) cache.clear();
  cache.set(key, html);
  return html;
}
