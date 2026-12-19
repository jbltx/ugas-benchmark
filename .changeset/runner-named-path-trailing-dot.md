---
"ugas-benchmark": patch
---

`namedPath` now names what `path.resolve` named for every path shape, except a `..` after a symlink, which the kernel resolves. A symlink followed by `/.`, `/`, `/./` or `//` stays the symlink, so `pnpm bench:python-env --rebuild` refuses it instead of removing its marked target, and the grader still refuses a symlinked solution root. On Windows `namedPath` and `realish` are `path.resolve` again, so drive, UNC and forward-slash paths work in the grader and skills lock CLI as before.
