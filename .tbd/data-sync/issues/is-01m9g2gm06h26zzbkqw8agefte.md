---
type: is
id: is-01m9g2gm06h26zzbkqw8agefte
title: Edit tab loses answers when the form server stops before Save
kind: bug
status: closed
priority: 1
version: 2
labels: []
dependencies: []
review: null
created_at: 2026-12-10T13:33:04.390Z
updated_at: 2026-12-10T13:33:48.868Z
closed_at: 2026-12-10T13:33:48.868Z
close_reason: "Fixed in 77bfbd4: answers kept in the browser and restored, clear Save failure message, saved skips stay skipped. Installed and the SCF editor restarted on it."
resolution: null
duplicate_of: null
---
The SCF feedback editor was started from an agent shell and stopped with that session. The tunnel then returned its HTML 502 page, so images broke, Save showed 'Unexpected token <' and the answers were lost on reload. Fix: keep unsaved answers in localStorage and restore them, explain a failed Save, keep saved skips as Unskip.
