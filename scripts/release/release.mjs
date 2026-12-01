// release-kit · sha256:bcb3206f68e3 · generated copy; edit claude-config/release and re-sync.
/**
 * Publishes a GitHub release. The repo's release workflow then builds and
 * ships whatever the project ships: an image, a package, a zip.
 *
 *   npm run release                  asks patch / minor / major
 *   npm run release -- minor         skips the question
 *   npm run release -- 1.2.0         exact version
 *   npm run release -- --dry-run     sets the version and notes and runs the checks; no commit, no release
 *   npm run release -- --no-edit     use the notes as they are, don't open the editor
 *   npm run release -- --yes         don't ask for confirmation
 *
 * The flow:
 *   1. Checks: GitHub CLI signed in, on the release branch, nothing
 *      uncommitted, level with origin, local tags agree with origin's, and
 *      the release workflow exists.
 *   2. Picks the version. It must be higher than both the latest release and
 *      the committed version, and not already tagged.
 *   3. Sets the version (the kind adapter does it, e.g. `npm version` for an
 *      npm package), then runs verify and build.
 *   4. Release notes: release-notes.md, newest first, one "# vX.Y.Z" heading
 *      per release. Text above the newest released heading is the draft; it
 *      moves under the new heading and opens in your editor. With no draft,
 *      the commits since the last release fill it.
 *   5. Commits "Release vX.Y.Z", pushes, creates the GitHub release on that
 *      commit, and watches the workflow it starts until it finishes.
 *
 * A dry run stops after step 4 and leaves the version and notes changed; the
 * next run accepts them, as long as the version files differ from the
 * committed ones only in the version.
 *
 * Everything is inferred from the repo. Anything that differs goes in an
 * optional release.config.json at the repo root:
 *
 *   {
 *     "kind": "npm",
 *     "branch": "main",
 *     "verify": "npm run verify",
 *     "build": "npm run build -- {tag}",
 *     "workflow": "release.yml",
 *     "editor": "zed --wait",
 *     "notes": "release-notes.md",
 *     "after": ["Image: ghcr.io/{repo}:{version}"]
 *   }
 *
 * Commands and "after" lines may use {tag} (v1.2.3), {version} (1.2.3) and
 * {repo} (owner/name).
 *
 * The editor is release.config.json's, then RELEASE_EDITOR, VISUAL, EDITOR,
 * git's core.editor, then Zed or VS Code if installed. Zed and VS Code get
 * --wait added, so the script carries on when you close the tab.
 *
 * Shared across repos from claude-config/release; see its README.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import {
  PARTS, bump, compareVersions, baseVersion, resolveVersion, fill, repoSlug, clobberedTags,
  parseCommits, formatCommits, draftNotes, finishNotes, releaseBody, pickEditor, config,
} from "./lib.mjs";
import * as npmKind from "./kinds/npm.mjs";

/** Kinds in the order they're detected. A more specific kind goes first. */
const KINDS = [npmKind];

/* -- side effects --------------------------------------------------------------------------- */

const root = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  } catch {
    return process.cwd();
  }
})();

const read = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: "utf8" }).trim();
const tryRead = (cmd, args) => { try { return read(cmd, args); } catch { return ""; } };
const readJson = (file) => (existsSync(join(root, file)) ? JSON.parse(readFileSync(join(root, file), "utf8")) : null);
const show = (file) => tryRead("git", ["show", `HEAD:${file}`]);

// shell: true so npm (npm.cmd on Windows) resolves. Versions are validated before use.
const run = (command) => spawnSync(command, { cwd: root, stdio: "inherit", shell: true }).status === 0;
const quiet = (command) => spawnSync(command, { cwd: root, stdio: "ignore", shell: true }).status === 0;
const git = (...args) => spawnSync("git", args, { cwd: root, stdio: "inherit" }).status === 0;
const gh = (...args) => spawnSync("gh", args, { cwd: root, stdio: "inherit" }).status === 0;

// git may check text files out with CRLF on Windows; keep whichever the file has.
const readText = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
function writeText(file, text, like) {
  writeFileSync(file, /\r\n/.test(like) ? text.replace(/\r?\n/g, "\r\n") : text);
}

function fail(message) {
  console.error(`\x1b[31m${message}\x1b[0m`);
  process.exit(1);
}

const warn = (message) => console.warn(`\x1b[33m${message}\x1b[0m`);

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}

function readCommitsSince(tag) {
  const hasTag = Boolean(tag) && quiet(`git rev-parse --verify --quiet refs/tags/${tag}`);
  const range = hasTag ? [`${tag}..HEAD`] : ["HEAD"];
  return parseCommits(tryRead("git", ["log", ...range, "--no-merges", "--reverse", "--format=%s%x1f%b%x1f%N%x1e"]));
}

/** Puts the draft under the new heading, opens it, and returns the cleaned notes. */
async function editNotes(cfg, file, version, released, commitsText, { noEdit }) {
  const original = readText(file);
  writeText(file, draftNotes(original, version, released, commitsText), original);
  if (!noEdit) {
    const gitEditor = tryRead("git", ["config", "core.editor"]);
    const editor = pickEditor({ configured: cfg.editor, env: process.env, gitEditor })
      ?? pickEditor({ installed: ["zed", "code"].filter((cmd) => quiet(`${cmd} --version`)) });
    if (editor) {
      console.log(`\nOpening ${cfg.notes} with ${editor}. Write under "# v${version}", save, and close the tab.`);
      if (!run(`${editor} "${file}"`)) fail("The editor exited with an error. Nothing released.");
    } else {
      await ask(`\nEdit the "# v${version}" section of ${cfg.notes}, save it, then press Enter.`);
    }
  }
  const edited = readText(file);
  const finished = finishNotes(edited, version);
  if (!finished) fail(`${cfg.notes} has no "# v${version}" heading any more. Nothing released.`);
  writeText(file, finished.text, edited);
  return finished.notes;
}

/** Fetches origin's branch and tags. Fails if local tags disagree with origin's. */
function fetchOrigin(branch) {
  // Not --quiet: that hides the "would clobber existing tag" lines, which are
  // the whole diagnosis when a local tag disagrees with origin.
  const result = spawnSync("git", ["fetch", "--tags", "origin", branch], { cwd: root, encoding: "utf8" });
  if (result.status === 0) return;
  const clobbered = clobberedTags(result.stderr);
  if (clobbered.length) {
    fail(`Your local tags disagree with origin's: ${clobbered.join(", ")}.\n`
      + "  Take origin's as the truth with: git fetch --tags --force\n"
      + "  then check what moved before releasing.");
  }
  fail(`Couldn't fetch from origin, so the release can't be checked against it.\n  git said: ${result.stderr.trim()}`);
}

async function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const yes = argv.includes("--yes");
  const noEdit = argv.includes("--no-edit");
  const choice = argv.find((a) => !a.startsWith("--"));

  const cfg = config({
    pkg: readJson("package.json"),
    hasVerifyPs1: existsSync(join(root, "verify.ps1")),
    overrides: readJson("release.config.json") ?? {},
  });
  const kind = cfg.kind
    ? KINDS.find((k) => k.name === cfg.kind) ?? fail(`No release kind called "${cfg.kind}". Known: ${KINDS.map((k) => k.name).join(", ")}.`)
    : KINDS.find((k) => k.detect(root)) ?? fail("Couldn't tell what kind of project this is. Set \"kind\" in release.config.json.");
  const notesFile = join(root, cfg.notes);
  const versionFiles = kind.files(root);

  // Release exactly what's on GitHub, so the tag matches what was tested. The
  // notes may have uncommitted drafting, and the version files the version a
  // dry run wrote; both are committed with the release.
  if (!quiet("gh auth status")) fail("GitHub CLI isn't signed in. Run: gh auth login");
  if (read("git", ["branch", "--show-current"]) !== cfg.branch) fail(`Switch to ${cfg.branch} first.`);
  // Raw output, not read(): trimming would eat the first line's status column.
  const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root, encoding: "utf8" });
  const dirty = status.split("\n")
    .map((line) => line.slice(3).replace(/^.* -> /, "").trim()).filter(Boolean)
    .filter((path) => path !== cfg.notes
      && !(versionFiles.includes(path) && kind.onlyVersionChanged(path, show(path), readText(join(root, path)))));
  if (dirty.length) fail(`Commit or discard these first:\n  ${dirty.join("\n  ")}`);
  fetchOrigin(cfg.branch);
  if (read("git", ["rev-parse", "HEAD"]) !== read("git", ["rev-parse", `origin/${cfg.branch}`])) {
    fail(`Local ${cfg.branch} and origin/${cfg.branch} differ. Push or pull first.`);
  }
  if (!existsSync(join(root, ".github/workflows", cfg.workflow))) {
    fail(`No .github/workflows/${cfg.workflow}, so nothing would build the release.`);
  }
  const problems = kind.problems(root);
  if (problems.length) fail(problems.join("\n"));

  const released = new Set(
    tryRead("git", ["ls-remote", "--tags", "origin"]).split("\n")
      .map((line) => /refs\/tags\/v([^^]+)$/.exec(line)?.[1]).filter(Boolean),
  );
  const latest = tryRead("gh", ["release", "view", "--json", "tagName", "--jq", ".tagName"]);
  const committed = kind.committedVersion(show);
  const base = baseVersion(latest, committed);

  // A tag newer than the latest release means an earlier release never finished.
  const newestTag = baseVersion(...released);
  if (newestTag && (!latest || compareVersions(newestTag, latest) > 0)) {
    warn(`v${newestTag} is tagged on GitHub but has no release, so an earlier release may not have finished.`);
  }

  const { id } = kind.read(root);
  let version = choice && resolveVersion(choice, base);
  if (choice && !version) fail(`"${choice}" isn't patch, minor, major or a version like 1.2.3.`);

  if (!version) {
    console.log(`\n${id}: latest release ${latest || "none"}, committed ${committed ?? "none"}`);
    if (base) PARTS.forEach((p, i) => console.log(`  ${i + 1}) ${p.padEnd(5)}  v${bump(base, p)}`));
    const prompt = base ? "Choose 1-3, or type a version: " : "First release version (like 1.0.0): ";
    while (!version) {
      const answer = await ask(prompt);
      if (!answer) { console.log("Cancelled."); return; }
      version = resolveVersion(answer, base);
      if (!version) console.log("Not a choice or a version like 1.2.3.");
    }
  }
  const tag = `v${version}`;

  if (base && compareVersions(version, base) <= 0) fail(`${tag} isn't higher than ${base}.`);
  if (released.has(version)) fail(`${tag} already exists on GitHub.`);

  // Written before the checks so verify and build see the release's version.
  if (!kind.setVersion(root, version, run)) fail(`Couldn't set the version to ${version}. Nothing released.`);
  const kept = `${versionFiles.join(", ")} (${version}) and ${cfg.notes} keep their changes; the next run picks them up.`;

  if (cfg.verify) {
    console.log(`\n> ${cfg.verify}`);
    if (!run(cfg.verify)) fail(`Checks failed. Nothing released. ${kept}`);
  } else warn("No verify command found; skipping checks.");

  if (cfg.build) {
    const build = fill(cfg.build, version);
    console.log(`\n> ${build}`);
    if (!run(build)) fail(`Build failed. Nothing released. ${kept}`);
  }

  const commitsText = formatCommits(readCommitsSince(base ? `v${base}` : ""));
  const notes = await editNotes(cfg, notesFile, version, released, commitsText, { noEdit });
  console.log(notes ? `\nNotes for ${tag}:\n${notes.replace(/^/gm, "  | ")}` : `\nNo notes for ${tag}; just the generated ones.`);

  if (dryRun) {
    console.log(`\nDry run: nothing committed, pushed or published. ${kept}`);
    return;
  }

  const question = `\nCommit "Release ${tag}", push to ${cfg.branch} and publish? [y/N] `;
  if (!yes && (await ask(question)).toLowerCase() !== "y") {
    console.log(`Cancelled. ${kept}`);
    return;
  }

  if (!git("add", "--", ...versionFiles, cfg.notes) || !git("commit", "-m", `Release ${tag}`)) {
    fail(`Commit failed. ${versionFiles.join(", ")} and the notes are changed but not committed; nothing released.`);
  }
  if (!git("push", "origin", `HEAD:${cfg.branch}`)) {
    fail(`Push failed. "Release ${tag}" is committed locally; push it, then publish with:\n`
      + `  gh release create ${tag} --target ${cfg.branch} --title ${tag} --generate-notes`);
  }
  const sha = read("git", ["rev-parse", "HEAD"]);
  const repo = repoSlug(tryRead("git", ["remote", "get-url", "origin"]));

  // Creates the tag on GitHub at the release commit and publishes, which starts
  // the release workflow. gh puts --notes above the generated notes.
  const suffix = kind.bodySuffix?.({ repo, tag, version }) ?? "";
  if (!gh("release", "create", tag, "--target", sha, "--title", tag, "--generate-notes", "--notes", releaseBody(notes, suffix))) {
    fail(`gh release create failed. "Release ${tag}" is pushed; publish it from GitHub's Releases page.`);
  }
  git("fetch", "--quiet", "--tags", "origin");

  // A release event's run reports the tag as its branch; wait for it to appear.
  let runId = "";
  for (let i = 0; i < 15 && !runId; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    runId = tryRead("gh", ["run", "list", "--workflow", cfg.workflow, "--event", "release", "--branch", tag,
      "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId"]);
  }
  if (!runId) fail(`Released ${tag}, but couldn't find its workflow run. Check the Actions tab.`);
  if (!gh("run", "watch", runId, "--exit-status")) fail(`The workflow failed for ${tag}. The release exists, but what it ships may not.`);

  console.log(`\nReleased ${tag}: https://github.com/${repo}/releases/tag/${tag}`);
  for (const line of cfg.after) console.log(`  ${fill(line, version, repo)}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => fail(error.message));
}
