---
"ugas-benchmark": patch
---

Keep every other path shape as it was while `..` after a symlink is now read the way the kernel does. `realish` walks the existing part through the kernel and keeps its old behaviour past it (a missing tail, a dangling symlink or a file in the middle are not refused). A new `namedPath` resolves the parents and keeps the final name unfollowed, for checks about the name given: the grader again refuses a symlinked solution root, the environment builder does not act through a symlinked environment directory, and an agent binary linked from a forbidden root is refused. The runner resolves the whole Python environment path, so a symlink to a valid environment works again.
