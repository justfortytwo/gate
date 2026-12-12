// Compile src/ to dist/ once per vitest run. Test files that spawn the built hook,
// CLI or store must not build themselves: parallel builds rewrite dist/ while
// another file's subprocess is importing from it.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export default function setup(): void {
  const root = process.cwd();
  execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc')], { cwd: root, stdio: 'inherit' });
}
