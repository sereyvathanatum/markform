---
type: is
id: is-01m9ertjpfsr2ptcm9sgp1arb1
title: Serve tab bar overflows at phone width
kind: bug
status: open
priority: 3
version: 2
labels: []
dependencies: []
created_at: 2026-12-10T01:24:30.542Z
updated_at: 2026-12-10T01:54:13.200Z
---
At 375px wide the Values and Schema tab buttons extend past the viewport (document scrollWidth 500px), causing horizontal page scroll. Let .tab-bar wrap or scroll horizontally. Also: the fixed Save button (bottom-right) covers content on phones, including the pager's Next button until the page is scrolled to the end.
