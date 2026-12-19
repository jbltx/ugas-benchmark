---
"ugas-benchmark": patch
---

Resolve every path from the user the way the kernel does. `--protect`, `--runs-dir`, `--out`, `--skills-dir`, `--claude-bin`, `UGAS_BENCH_PYTHON_ENV`, host PATH entries and the defaults built from TMPDIR, HOME and XDG_CACHE_HOME now go through one resolver at the edge, so `base/link/../x` names the directory the symlink leads to, not `base/x`. A path that cannot be resolved unambiguously is refused, naming the flag, before anything is written. `realish` now refuses relative paths and `.` or `..` components.
