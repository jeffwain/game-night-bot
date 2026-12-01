// Tests for the release guards themselves.
//
// release-doctor.js exists to catch a bad release, so a silent regression in
// it is worse than not having it: you would trust a green audit that no longer
// checks anything. Each case below builds a
// throwaway git repo in a specific broken shape and asserts the guard fires,
// with the message that tells you what to do.
//
// Node rather than shell so it runs on Windows too.
//
// Run with: npm test

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const ROOT = mkdtempSync(path.join(tmpdir(), 'release-guards-'));

let pass = 0;
const failures = [];

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// Run a guard script and capture exit code + BOTH streams.
//
// Warnings go to stderr even on a successful run, so capturing only stdout on
// exit 0 silently drops half of what these scripts say -- which is exactly the
// half the unreachable-origin case is about.
function run(cwd, script) {
  const opts = { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    const proc = spawnSync(process.execPath, [path.join(SCRIPTS, script)], opts);
    if (proc.error) throw proc.error;
    return { code: proc.status ?? 0, out: `${proc.stdout ?? ''}${proc.stderr ?? ''}` };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

const indent = (s) => String(s).split('\n').map(l => '      ' + l).join('\n');

function expect(name, cwd, script, wantCode, needle) {
  const { code, out } = run(cwd, script);
  if (code !== wantCode) {
    failures.push(`${name}\n    expected exit ${wantCode}, got ${code}\n${indent(out)}`);
    return;
  }
  if (needle && !out.includes(needle)) {
    failures.push(`${name}\n    output missing: ${needle}\n${indent(out)}`);
    return;
  }
  console.log('  PASS  ' + name);
  pass++;
}

function writeVersions(dir, pkgVersion, lockVersion = pkgVersion) {
  writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: 'x', version: pkgVersion }, null, 2) + '\n');
  writeFileSync(path.join(dir, 'package-lock.json'),
    JSON.stringify({ name: 'x', version: lockVersion, packages: { '': { version: lockVersion } } }, null, 2) + '\n');
}

function newRepo(name) {
  const dir = path.join(ROOT, name);
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { stdio: 'ignore' });
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Release Guard Test');
  // Never let a developer's global config change the outcome.
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  return dir;
}

const commit = (dir, message) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); };

try {
  // ---------------------------------------------------------- 1. healthy
  {
    const d = newRepo('healthy');
    writeVersions(d, '1.0.0');
    commit(d, 'v1.0.0');
    git(d, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
    expect('a healthy repo passes the doctor', d, 'release-doctor.js', 0, 'Every tag agrees');
  }

  // ----------------------------------------- 5. a tag naming the wrong commit
  // This is the shape that stranded v2.2.1.
  {
    const d = newRepo('stranded');
    writeVersions(d, '1.0.0');
    commit(d, 'v1.0.0');
    git(d, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
    writeVersions(d, '1.1.0');
    commit(d, 'the feature');
    git(d, 'tag', '-a', 'v1.1.0', '-m', 'v1.1.0');
    writeVersions(d, '1.2.0');
    commit(d, 'more work');
    git(d, 'tag', '-a', 'v1.3.0', '-m', 'v1.3.0');   // names 1.3.0; commit says 1.2.0
    expect('the doctor catches a mismatched tag', d, 'release-doctor.js', 1, 'package.json says 1.2.0');
    expect('the doctor will not invent a commit to move to', d, 'release-doctor.js', 1,
      'no commit in this history carries that version');
  }

  // A tag for the CURRENT version, sitting on a commit that predates the bump.
  {
    const d = newRepo('desync');
    writeVersions(d, '1.0.0');
    commit(d, 'old');
    git(d, 'tag', '-a', 'v1.1.0', '-m', 'v1.1.0');   // tagged before bumping
    writeVersions(d, '1.1.0');
    commit(d, 'bump to 1.1.0');
    // The doctor names the commit that would fix it.
    const head = git(d, 'rev-parse', '--short', 'HEAD');
    expect('the doctor names the commit to move the tag to', d, 'release-doctor.js', 1,
      `git tag -a v1.1.0 ${head}`);
  }

  // ------------------------------------------ 6c. tags disagreeing with origin
  // The case that started this: a local tag pointing somewhere else than
  // origin's. git refuses the whole fetch rather than overwrite it, which also
  // silently blocks every OTHER tag from updating.
  {
    const d = newRepo('clobber');
    writeVersions(d, '1.0.0');
    commit(d, 'first');
    const first = git(d, 'rev-parse', 'HEAD');
    writeVersions(d, '1.0.0');
    writeFileSync(path.join(d, 'more.txt'), 'more\n');
    commit(d, 'second');

    const bare = path.join(ROOT, 'clobber-origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
    git(d, 'remote', 'add', 'origin', bare);
    git(d, 'push', '-q', '-u', 'origin', 'main');
    git(d, 'tag', 'v1.0.0');                 // on HEAD (second)
    git(d, 'push', '-q', 'origin', 'v1.0.0');
    git(d, 'tag', '-f', 'v1.0.0', first);    // local now disagrees with origin

    expect('the doctor shows both sides', d, 'release-doctor.js', 1, 'on origin');
  }

  // ------------------------------------------------ 6d. tag never pushed
  // Local-only release tag: the workflow fires on tag pushes, so nothing ran.
  {
    const d = newRepo('unpushed');
    writeVersions(d, '1.0.0');
    commit(d, 'v1.0.0');
    const bare = path.join(ROOT, 'unpushed-origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
    git(d, 'remote', 'add', 'origin', bare);
    git(d, 'push', '-q', '-u', 'origin', 'main');
    git(d, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0');   // never pushed

    expect('the doctor spots a tag that was never pushed', d, 'release-doctor.js', 1,
      'never pushed');
  }

  // --------------------------------------- 6e. agreeing with origin is quiet
  {
    const d = newRepo('agrees');
    writeVersions(d, '1.0.0');
    commit(d, 'v1.0.0');
    const bare = path.join(ROOT, 'agrees-origin.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
    git(d, 'remote', 'add', 'origin', bare);
    git(d, 'push', '-q', '-u', 'origin', 'main');
    git(d, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
    git(d, 'push', '-q', 'origin', 'v1.0.0');

    expect('tags matching origin pass cleanly', d, 'release-doctor.js', 0, 'matches origin');
  }

  // ------------------------------- 6f. committing after a release is not an error
  // Every released tag falls behind HEAD the moment you commit again. Flagging
  // that as a problem every time is how a checker trains you to ignore it.
  {
    const d = newRepo('after-release');
    writeVersions(d, '1.0.0');
    commit(d, 'v1.0.0');
    git(d, 'tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
    writeFileSync(path.join(d, 'work.txt'), 'more work\n');
    commit(d, 'kept working');

    expect('commits after a release are reported, not flagged', d, 'release-doctor.js', 0,
      'unreleased');
  }

  // ------------------------------------------------- 7. version never tagged
  {
    const d = newRepo('untagged');
    writeVersions(d, '2.0.0');
    commit(d, 'v2.0.0');
    git(d, 'tag', '-a', 'v2.0.0', '-m', 'v2.0.0');
    writeVersions(d, '2.1.0');
    commit(d, 'bumped but never tagged');
    expect('the doctor spots a version with no tag', d, 'release-doctor.js', 1, 'no v2.1.0 tag');
  }

  // --------------------------------------------------- 8. lightweight tag
  // gh release create makes lightweight tags, so they're the normal case now.
  {
    const d = newRepo('lightweight');
    writeVersions(d, '1.0.0');
    commit(d, 'v1.0.0');
    git(d, 'tag', 'v1.0.0');
    expect('a lightweight tag passes', d, 'release-doctor.js', 0, 'Every tag agrees');
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} release-guard case(s) failed:\n`);
    for (const f of failures) console.error('  ' + f + '\n');
    process.exit(1);
  }

  console.log(`\n✅ ALL RELEASE GUARD TESTS PASSED (${pass} checks) ✅`);
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
