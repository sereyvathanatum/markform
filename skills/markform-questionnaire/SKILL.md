---
name: markform-questionnaire
description: Create blank Markform (.form.md) questionnaires that a person answers in the local browser editor and returns manually. Use when asked to turn clarifying questions, project decisions, or an intake checklist into a Markform.
---

# Write a Markform questionnaire

Before carrying out the underlying task, identify ambiguities, decisions the
user needs to make, and assumptions in your own proposed approach that could
have meaningful consequences if wrong. Ask as many questions as you need to
resolve them. Make consequential assumptions explicit in the questions and ask
the user to confirm or correct them.

Use the user's wording and language where practical. Put essential context in
the field label. Keep each question focused on one decision and group related
questions when it helps.

Write a UTF-8 `.form.md` file with the Markdown below as a template. When you
cannot create a file, give the complete source in a single fenced code block
with a suggested `.form.md` filename. The file itself starts with the frontmatter
or opening form tag.

## Field choices

- Use `single_select` for a dropdown with exactly one answer, including Yes/No.
  Add an explicit “Unsure” option when uncertainty affects the next step.
- Use `multi_select` for checkboxes where several choices can apply.
- Use `string` for an open answer. The browser editor displays it on one line.
  Use `string_list` for genuinely separate lines or items.
- Mark a question `required=true` when its answer is needed to proceed. Add a
  separate optional text field when the user may need to explain a choice.
- A form with more than 20 questions appears 20 to a page in the **Edit** tab,
  and **Next** stays blocked until the page's required questions are answered.
  Keep `required=true` for answers you cannot proceed without.

Use ordinary Markdown headings inside the form for the title, titled groups,
and questions. Place each question heading immediately before its field tag
and use the same wording in the heading and the field label. A conventional
Markdown preview shows those headings above the options and saved answers.

## Images and extra context

When the person needs to see something to answer (a screenshot, diagram,
mockup, or chart), attach it to the question. Save the image in an `images/`
folder next to the form, then add a `description` block directly after the
field's closing tag that references the field ID:

```markdown
<!-- /field -->

<!-- description ref="layout" -->
![Current and proposed layouts side by side](images/layouts.png)
<!-- /description -->
```

The **Edit** tab shows the description, image included, between the question
and its answer controls. Use a path relative to the form and alt text that
says what the image shows. The editor works offline, so remote `https://`
images appear only as links. Copy them into `images/` instead. A description
can also hold short Markdown text, such as a sentence of background or a list
of what each option means. When you share the form, share the `images/`
folder with it.

## Tags and IDs

Use HTML comment tags, unique field IDs, and unique option IDs within each
question. Use lowercase letters, digits, and underscores for IDs and
`role="user"` for fields. Put every dropdown or checkbox option on its own
`- [ ] Label <!-- #option_id -->` line. Leave choices unchecked and text fields
empty unless the user explicitly supplied answers.

## Example

```markdown
---
markform:
  spec: MF/0.1
  title: Project brief
---

<!-- form id="project_brief" -->

# Project brief

<!-- group id="decisions" title="Project decisions" -->

## Project decisions

### Should the report be public?

<!-- field kind="single_select" id="public_access" role="user" label="Should the report be public?" required=true -->
- [ ] Yes <!-- #yes -->
- [ ] No <!-- #no -->
<!-- /field -->

### Which format should the report use?

<!-- field kind="single_select" id="format" role="user" label="Which format should the report use?" required=true -->
- [ ] PDF <!-- #pdf -->
- [ ] Markdown <!-- #markdown -->
<!-- /field -->

### Which sections should the report include?

<!-- field kind="multi_select" id="sections" role="user" label="Which sections should the report include?" -->
- [ ] Summary <!-- #summary -->
- [ ] Timeline <!-- #timeline -->
- [ ] Budget <!-- #budget -->
<!-- /field -->

### What else should the report cover?

<!-- field kind="string" id="notes" role="user" label="What else should the report cover?" --><!-- /field -->

<!-- /group -->
<!-- /form -->
```

## Check and hand off

If a local Markform CLI is already available, run
`markform inspect questionnaire.form.md` to confirm that it parses and contains
the intended fields. Otherwise, check tag pairing, IDs, and
option lists by inspection.

Tell the user to open the file in their local Markform editor, complete it in the
**Edit** tab, and click **Save**. Markform saves a completed copy such as
`questionnaire-filled1.form.md`. The user can paste their answers or share that
file whenever they are ready. Wait for their answers before carrying out the
underlying task. If any ambiguity or risky assumption remains, ask follow-up
questions and wait for clarification before proceeding.
Keep this handoff manual. The authoring task needs no server, agent integration,
account credentials, or automatic submission.

If the user asks you to start the editor for them, run it as its own service, for
example `systemd-run --user --unit=markform-<name> --working-directory="$PWD"
"$(command -v markform)" questionnaire.form.md`. Do not start it from your shell
with `&`, `nohup` or `setsid`: it stops when your session restarts, and the user's
next **Save** fails. Stop it with `systemctl --user stop markform-<name>`.
