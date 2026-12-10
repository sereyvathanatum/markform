/**
 * Doc block bodies keep their Markdown (images, links, lists) through parse and save.
 */

import { describe, expect, it } from 'vitest';

import { parseForm } from '../../../src/engine/parse.js';
import { serializeForm } from '../../../src/engine/serialize.js';

const COMMENT_FORM = `---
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
Compare the two options:

![Layout A](images/layout-a.png "Option A")

- **A** keeps the [sidebar](https://example.com/sidebar)
- *B* hides it
<!-- /description -->

<!-- /group -->
<!-- /form -->
`;

const EXPECTED_BODY = `Compare the two options:

![Layout A](images/layout-a.png "Option A")

- **A** keeps the [sidebar](https://example.com/sidebar)
- *B* hides it`;

describe('doc block Markdown bodies', () => {
  it('keeps images, links, emphasis, and lists verbatim', () => {
    const form = parseForm(COMMENT_FORM);
    expect(form.docs).toEqual([
      { tag: 'description', ref: 'layout', bodyMarkdown: EXPECTED_BODY, report: undefined },
    ]);
  });

  it('keeps the image after a save', () => {
    const form = parseForm(COMMENT_FORM);
    const saved = serializeForm(form, { includeMarkdownHeadings: true });
    expect(saved).toContain(
      `<!-- description ref="layout" -->\n${EXPECTED_BODY}\n<!-- /description -->`,
    );
    expect(parseForm(saved).docs[0]?.bodyMarkdown).toBe(EXPECTED_BODY);
  });

  it('removes indentation shared by the body lines', () => {
    const form = parseForm(`{% form id="f" %}
{% group id="g" %}
{% field kind="string" id="name" label="Name" %}{% /field %}
{% description ref="name" %}
    ![Badge](badge.png)

    Your full name.
{% /description %}
{% /group %}
{% /form %}
`);
    expect(form.docs[0]?.bodyMarkdown).toBe('![Badge](badge.png)\n\nYour full name.');
  });

  it('reads single-line doc blocks as text', () => {
    const form = parseForm(`{% form id="f" %}
{% group id="g" %}
{% field kind="string" id="name" label="Name" %}{% /field %}
{% instructions ref="name" %}Use your legal name.{% /instructions %}
{% /group %}
{% /form %}
`);
    expect(form.docs[0]?.bodyMarkdown).toBe('Use your legal name.');
  });
});
