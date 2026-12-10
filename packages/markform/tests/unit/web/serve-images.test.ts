/**
 * Images in doc blocks: Markdown rendering in the web views and local file serving.
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseForm } from '../../../src/engine/parse.js';
import { renderFormHtml, resolveLocalImage } from '../../../src/cli/commands/serve.js';
import { renderMarkdownContent, renderViewContent } from '../../../src/render/contentRenderers.js';

const FORM = `---
markform:
  spec: MF/0.1
---

<!-- form id="survey" -->
<!-- group id="design" title="Design" -->

<!-- field kind="single_select" id="layout" label="Which layout do you prefer?" -->
- [ ] A <!-- #a -->
- [ ] B <!-- #b -->
<!-- /field -->

<!-- description ref="layout" -->
![Layout A](images/layout-a.png)
<!-- /description -->

<!-- /group -->
<!-- /form -->
`;

const LAYOUT_IMG = '<img src="images/layout-a.png" alt="Layout A" class="md-image" loading="lazy">';

describe('Markdown images', () => {
  it('renders a relative image as an img tag', () => {
    expect(renderMarkdownContent('![Floor plan](images/floor_plan*2*.png "Level 1")')).toBe(
      '<div class="markdown-content"><p><img src="images/floor_plan*2*.png" alt="Floor plan" title="Level 1" class="md-image" loading="lazy"></p></div>',
    );
  });

  it('encodes spaces in angle-bracket sources', () => {
    expect(renderMarkdownContent('![Map](<maps/site map.png>)')).toContain(
      '<img src="maps/site%20map.png" alt="Map"',
    );
  });

  it('renders embedded data images inline', () => {
    expect(renderMarkdownContent('![Dot](data:image/png;base64,iVBORw0KGgo=)')).toContain(
      '<img src="data:image/png;base64,iVBORw0KGgo=" alt="Dot"',
    );
  });

  it('shows remote images as links so the page makes no network requests', () => {
    const html = renderMarkdownContent('![Chart](https://example.com/chart.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('<a href="https://example.com/chart.png"');
    expect(html).toContain('>Image: Chart</a>');
  });

  it('drops sources with other schemes and escapes alt text', () => {
    const html = renderMarkdownContent('![<b>x</b>](javascript:alert(1))');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('keeps an image inside a link', () => {
    expect(renderMarkdownContent('[![Logo](logo.png)](https://example.com)')).toContain(
      '<a href="https://example.com" target="_blank" class="url-link" data-url="https://example.com"><img src="logo.png" alt="Logo"',
    );
  });
});

describe('question images in the web form', () => {
  it('shows the image between the question label and its options in the Edit tab', () => {
    const html = renderFormHtml(parseForm(FORM));
    const label = html.indexOf('Which layout do you prefer?');
    const image = html.indexOf(LAYOUT_IMG);
    const options = html.indexOf('name="layout"');
    expect(label).toBeGreaterThan(-1);
    expect(image).toBeGreaterThan(label);
    expect(options).toBeGreaterThan(image);
  });

  it('shows the image in the Form tab', () => {
    expect(renderViewContent(parseForm(FORM))).toContain(LAYOUT_IMG);
  });
});

describe('resolveLocalImage', () => {
  let root: string;
  let formDir: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'markform-images-'));
    formDir = join(root, 'form');
    await mkdir(join(formDir, 'images'), { recursive: true });
    await writeFile(join(formDir, 'images', 'layout a.png'), 'png');
    await writeFile(join(formDir, 'notes.txt'), 'text');
    await writeFile(join(root, 'secret.png'), 'png');
    await symlink(join(root, 'secret.png'), join(formDir, 'link.png'));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('returns an image inside the form folder', async () => {
    await expect(resolveLocalImage(formDir, '/images/layout%20a.png?v=1')).resolves.toEqual({
      path: join(formDir, 'images', 'layout a.png'),
      contentType: 'image/png',
    });
  });

  it.each([
    ['a path outside the folder', '/../secret.png'],
    ['an encoded path outside the folder', '/%2e%2e/secret.png'],
    ['a symlink to a file outside the folder', '/link.png'],
    ['a non-image file', '/notes.txt'],
    ['a missing image', '/images/missing.png'],
    ['a malformed URL', '/%E0%A4%A.png'],
  ])('rejects %s', async (_label, url) => {
    await expect(resolveLocalImage(formDir, url)).resolves.toBeNull();
  });
});
