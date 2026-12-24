---
"ugas-benchmark": minor
---

The grader runs each entity file through the spec's `formatSpelling` before the schema stage, so a tolerated spelling (a root `id`, `op: add`, a `duration` group, ...) grades as the format's own. Every later stage reads the rewritten document. The notes it returns go in the result record as an optional `grade.spelling` list of `{path, message}`, absent when there are none.
