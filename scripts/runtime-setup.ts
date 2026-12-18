// Clones the pinned ugas-js commit into `.ugas-js/` and installs it. Idempotent.
// package.json links `@ugas/runtime` to `.ugas-js/packages/runtime`.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const pin = JSON.parse(readFileSync(resolve(root, 'ugas-js.pin.json'), 'utf8')) as { source: string; commit: string; dir: string };
// A URL is used as given; anything else is a path relative to this repo.
const source = /^[a-z][a-z0-9+.-]*:\/\//i.test(pin.source) ? pin.source : resolve(root, pin.source);
const dir = resolve(root, pin.dir);

function run(cmd: string, args: string[], cwd: string): void {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

if (!existsSync(resolve(dir, '.git'))) run('git', ['clone', '--no-checkout', source, dir], root);
else run('git', ['fetch', source, '+refs/heads/*:refs/remotes/origin/*'], dir);
run('git', ['checkout', '--force', '--detach', pin.commit], dir);
run('git', ['clean', '-fdx', '-e', 'node_modules'], dir);
run('pnpm', ['install', '--frozen-lockfile'], dir);
// Recreate the link in this repo in case the clone was missing at the last install.
run('pnpm', ['install', '--frozen-lockfile'], root);
console.log(`ugas-js at ${pin.commit} in ${pin.dir}`);
