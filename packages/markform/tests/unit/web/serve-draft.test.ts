/**
 * Unsaved answers kept in the browser by the serve Edit tab.
 *
 * The page script stores a copy of the answers in localStorage and restores it
 * after a reload. These tests cover the markup it relies on and the messages it
 * shows when the form server stops answering.
 */

import { Script } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { parseForm } from '../../../src/engine/parse.js';
import { renderFormHtml } from '../../../src/cli/commands/serve.js';

const FORM = `---
markform:
  spec: MF/0.1
---

<!-- form id="feedback_one" -->
<!-- group id="screen" title="Screen" -->

<!-- field kind="string" id="comment" label="Comment" --><!-- /field -->

<!-- /group -->
<!-- /form -->
`;

function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
}

describe('serve Edit tab draft', () => {
  const html = renderFormHtml(parseForm(FORM));

  it('names the form so each form keeps its own copy', () => {
    expect(html).toContain('id="markform" data-form-id="feedback_one"');
  });

  it('renders a hidden notice with a discard button', () => {
    expect(html).toMatch(/<div class="draft-notice" id="draft-notice" hidden>/);
    expect(html).toContain('id="draft-discard"');
  });

  it('stores drafts under a per-form key and explains a failed save', () => {
    const script = inlineScripts(html).join('\n');
    expect(() => new Script(script)).not.toThrow();
    expect(script).toContain("'markform-draft:' + editor.dataset.formId");
    expect(script).toContain('Not saved: the form server did not respond (HTTP ');
    expect(script).toContain('Not saved: the form server could not be reached. ');
    expect(script).not.toContain('await res.json();\n        if (res.ok && data.success)');
  });
});

describe('serve Edit tab skipped fields', () => {
  it('keeps a saved skip as an Unskip button so the next Save sends it again', () => {
    const html = renderFormHtml(
      parseForm(
        FORM.replace(
          '<!-- field kind="string" id="comment" label="Comment" -->',
          '<!-- field kind="string" id="comment" label="Comment" state="skipped" -->',
        ),
      ),
    );
    expect(html).toContain(
      '<button type="button" class="btn-skip btn-skip-active" data-skip-field="comment">Unskip</button>',
    );
    expect(html).toContain("document.querySelectorAll('.btn-skip.btn-skip-active')");
  });
});
