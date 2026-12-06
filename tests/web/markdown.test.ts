import { describe, expect, it } from 'vitest';
import { renderMarkdown, resolveImageSrc } from '../../web/src/markdown';

describe('Untrusted Markdown rendering', () => {
  it('keeps card markers in attribute text and renders each real card once', () => {
    const html = renderMarkdown('[Example](https://example.invalid "@@NM_CARD_0@@")\n\n<delegate to="QA">Check **types**. $&</delegate>');
    expect(html).toContain('title="@@NM_CARD_0@@"');
    expect(html.match(/class="md-delegate"/g)).toHaveLength(1);
    expect(html).toContain('<strong>types</strong>. $&amp;');
  });

  it('renders local raster images but requires a click to open remote images', () => {
    const html = renderMarkdown('![Remote](https://example.invalid/remote.png)\n\n![Local](chart.png)');
    expect(html).toContain('href="https://example.invalid/remote.png"');
    expect(html).not.toContain('src="https://example.invalid/remote.png"');
    expect(html).toContain('src="/api/media?path=chart.png"');
    expect(resolveImageSrc('data:image/svg+xml,fixture')).toBeNull();
  });
});
