---
type: is
id: is-01m9ertjgjddymtrw7vjha80fy
title: Paginate long forms in the serve Edit tab
kind: feature
status: closed
priority: 2
version: 2
labels: []
dependencies: []
review: null
created_at: 2026-12-10T01:24:30.354Z
updated_at: 2026-12-10T01:54:12.998Z
closed_at: 2026-12-10T01:54:12.998Z
close_reason: "Done in 09e904e: 20 questions per page, Next blocked until the page's required questions are answered."
resolution: null
duplicate_of: null
---
Questionnaires can have 100+ questions. Show one section (group) per page in the Edit tab, splitting groups over ~10 fields, with Prev/Next, a section list with per-section completion, and the page in the URL hash. Keep every input in the single <form> and hide inactive pages with CSS: formDataToPatches emits clear_field for any field missing from the POST body, so rendering only one page's inputs would erase answers on other pages. Design notes in the session that added question images (commit 79ebca2).
