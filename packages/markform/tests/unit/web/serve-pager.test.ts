/**
 * Pager for long forms in the serve Edit tab.
 *
 * The page script handles paging in the browser; these tests cover the markup it
 * relies on and check that the inline script parses.
 */

import { Script } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { parseForm } from '../../../src/engine/parse.js';
import {
  FORM_PAGE_SIZE,
  renderFormHtml,
  renderPagerHtml,
} from '../../../src/cli/commands/serve.js';

/** Build a form with `count` string questions; the first is required. */
function formWithQuestions(count: number): string {
  const fields = Array.from(
    { length: count },
    (_, i) =>
      `<!-- field kind="string" id="q${i + 1}" label="Question ${i + 1}"${i === 0 ? ' required=true' : ''} --><!-- /field -->`,
  ).join('\n\n');
  return `---
markform:
  spec: MF/0.1
---

<!-- form id="long" -->
<!-- group id="all" title="All questions" -->

${fields}

<!-- field kind="checkboxes" id="steps" label="Steps" checkboxMode="explicit" required=true -->
- [ ] Read <!-- #read -->
<!-- /field -->

<!-- /group -->
<!-- /form -->
`;
}

function pagerButtons(html: string): string[] {
  return [...html.matchAll(/class="pager-page" data-page="(\d+)"/g)].map((m) => m[1]!);
}

describe('renderPagerHtml', () => {
  it('renders nothing for a form that fits on one page', () => {
    expect(renderPagerHtml(FORM_PAGE_SIZE)).toEqual({ status: '', nav: '' });
  });

  it('renders a hidden pager with one button per page', () => {
    const { status, nav } = renderPagerHtml(FORM_PAGE_SIZE * 5 + 1);
    expect(status).toContain('id="pager-status"');
    expect(status).toContain(' hidden>');
    expect(nav).toContain(`data-page-size="${FORM_PAGE_SIZE}" hidden>`);
    expect(pagerButtons(nav)).toEqual(['0', '1', '2', '3', '4', '5']);
  });
});

describe('Edit tab paging', () => {
  it('uses 20 questions per page', () => {
    expect(FORM_PAGE_SIZE).toBe(20);
  });

  it('adds a pager when a form has more than one page of questions', () => {
    const html = renderFormHtml(parseForm(formWithQuestions(44)));
    // 44 string questions + 1 checkboxes question = 45 questions = 3 pages
    expect(pagerButtons(html)).toEqual(['0', '1', '2']);
    expect(html).toContain('id="pager-next"');
  });

  it('leaves short forms without a pager', () => {
    const html = renderFormHtml(parseForm(formWithQuestions(FORM_PAGE_SIZE - 1)));
    expect(html).not.toContain('id="pager-nav"');
  });

  it('marks each question with what the pager needs to check required answers', () => {
    const html = renderFormHtml(parseForm(formWithQuestions(2)));
    expect(html).toContain(
      '<div class="field" data-field-id="q1" data-kind="string" data-required="true">',
    );
    expect(html).toContain('<div class="field" data-field-id="q2" data-kind="string">');
    expect(html).toContain(
      'data-field-id="steps" data-kind="checkboxes" data-required="true" data-checkbox-mode="explicit"',
    );
  });

  it('ships inline scripts that parse as JavaScript', () => {
    const html = renderFormHtml(parseForm(formWithQuestions(44)));
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts.join('\n')).toContain('function initPager()');
    for (const script of scripts) {
      expect(() => new Script(script)).not.toThrow();
    }
    expect(scripts.join('\n')).toContain('/^#page-([0-9]+)$/');
  });
});
