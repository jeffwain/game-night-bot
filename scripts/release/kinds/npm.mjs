// release-kit · sha256:2cb8801eda55 · generated copy; edit claude-config/release and re-sync.
/**
 * Release kind for an npm package: an app, a library, or anything else whose
 * version lives in package.json. The version is set by npm itself, so
 * package.json and package-lock.json never disagree; `npm ci` fails outright
 * when they do.
 *
 * Every kind exports the same functions; release.mjs calls nothing else.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const name = "npm";

/** True when this kind fits the repo. */
export function detect(root) {
  return existsSync(join(root, "package.json"));
}

/** The package's name and its version in the working copy. */
export function read(root) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  return { id: pkg.name ?? "package", version: pkg.version ?? null };
}

/** The version as committed. `show(file)` returns a file's text at HEAD, or "". */
export function committedVersion(show) {
  try {
    return JSON.parse(show("package.json") || "{}").version ?? null;
  } catch {
    return null;
  }
}

/** The files a release commits. */
export function files(root) {
  return ["package.json", ...(existsSync(join(root, "package-lock.json")) ? ["package-lock.json"] : [])];
}

const lockVersion = (lock) => lock?.packages?.[""]?.version ?? lock?.version;

/** Problems that stop a release before anything changes. */
export function problems(root) {
  const lockFile = join(root, "package-lock.json");
  if (!existsSync(lockFile)) return [];
  const { version } = read(root);
  const found = lockVersion(JSON.parse(readFileSync(lockFile, "utf8")));
  return found === version ? [] : [
    `package.json is ${version} but package-lock.json is ${found}, which breaks npm ci.\n`
    + "  Fix it with: npm install --package-lock-only, then commit the lockfile.",
  ];
}

/**
 * True if a release file differs from its committed text only in the version,
 * as a dry run leaves it. Anything else has to be committed first.
 */
export function onlyVersionChanged(file, committedText, currentText) {
  const strip = (text) => {
    try {
      const json = JSON.parse(text || "{}");
      delete json.version;
      if (file === "package-lock.json" && json.packages?.[""]) delete json.packages[""].version;
      return json;
    } catch {
      return Symbol("unparseable");
    }
  };
  return isDeepStrictEqual(strip(committedText), strip(currentText));
}

/** Sets the version in package.json and the lockfile. `run` runs a shell command. */
export function setVersion(root, version, run) {
  return run(`npm version ${version} --no-git-tag-version --ignore-scripts --allow-same-version`);
}
