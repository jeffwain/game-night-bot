// release-kit · sha256:9f31f38412a7 · generated copy; edit claude-config/release and re-sync.
/**
 * Pure helpers for release.mjs: version math, release notes, editor choice and
 * config. No side effects, so release.test.mjs can cover them directly.
 *
 * Carried over from foundry-vtt-module-release's tools/release.mjs, minus the
 * Foundry-specific parts, which belong in a kind adapter.
 */

/** A release version, with or without the "v". */
export const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/* -- versions -- */

export const PARTS = ["patch", "minor", "major"];

function parse(version) {
  const match = SEMVER.exec(String(version ?? "").trim());
  if (!match) throw new Error(`"${version}" isn't a version like 1.2.3.`);
  return { nums: match.slice(1, 4).map(Number), pre: match[4] ?? "" };
}

/** Bumps a version or tag by "patch" | "minor" | "major". A pre-release drops its suffix. */
export function bump(from, part) {
  const { nums: [major, minor, patch], pre } = parse(from);
  if (part === "major") return `${major + 1}.0.0`;
  if (part === "minor") return `${major}.${minor + 1}.0`;
  if (part === "patch") return `${major}.${minor}.${pre ? patch : patch + 1}`;
  throw new Error(`"${part}" isn't patch, minor or major.`);
}

/** Negative, zero or positive, like a sort comparator. A pre-release sorts before its release. */
export function compareVersions(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  const diff = pa.nums[0] - pb.nums[0] || pa.nums[1] - pb.nums[1] || pa.nums[2] - pb.nums[2];
  if (diff || pa.pre === pb.pre) return diff;
  if (!pa.pre || !pb.pre) return pa.pre ? -1 : 1;
  return pa.pre.localeCompare(pb.pre, "en", { numeric: true });
}

/** The version to bump from: the highest of the ones given that are versions. */
export function baseVersion(...versions) {
  return versions
    .map((v) => String(v ?? "").trim().replace(/^v/, ""))
    .filter((v) => SEMVER.test(v))
    .sort(compareVersions)
    .pop() ?? null;
}

/**
 * Turns an answer into a version: a part name, its number in the menu
 * (1 patch, 2 minor, 3 major), or an exact version. Null if it's none of those.
 */
export function resolveVersion(answer, base) {
  const raw = String(answer ?? "").trim();
  const low = raw.toLowerCase();
  const part = PARTS.find((p, i) => low === p || low === String(i + 1));
  if (part) return base ? bump(base, part) : null;
  return SEMVER.test(raw) ? raw.replace(/^v/i, "") : null;
}

/** Fills {tag}, {version} and {repo} in a configured command or line. */
export function fill(text, version, repo = "") {
  return text.replaceAll("{tag}", `v${version}`).replaceAll("{version}", version).replaceAll("{repo}", repo);
}

/** Extracts "owner/repo" from the first GitHub URL, remote or "owner/repo" string that has one. */
export function repoSlug(...candidates) {
  for (const candidate of candidates) {
    const match = String(candidate ?? "").trim().match(/(?:^|github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/|$)/);
    if (match) return match[1];
  }
  return "";
}

/**
 * Tags git refused to fetch because a local tag of the same name points
 * somewhere else. That's a disagreement with origin, not a network problem.
 */
export function clobberedTags(fetchError) {
  return [...String(fetchError ?? "").matchAll(/\[rejected\]\s+(\S+)\s+->\s+\S+\s+\(would clobber existing tag\)/g)]
    .map((m) => m[1]);
}

/* -- release notes -- */

const HEADING = /^# v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$).*$/gm;
const COMMENTS = /<!--[\s\S]*?-->/g;

const placeholder = (version) =>
  `<!-- Notes for v${version}: write or paste markdown, save, then close this tab. Comments are removed. -->`;

/** Parses `git log --format=%s%x1f%b%x1f%N%x1e` output, dropping "Release vX.Y.Z" commits. */
export function parseCommits(logOutput) {
  if (!logOutput) return [];
  return logOutput
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject = "", body = "", notes = ""] = entry.split("\x1f").map((s) => s.trim());
      return { subject, body, notes };
    })
    .filter(({ subject }) => subject && !/^Release v?\d+\.\d+\.\d+/i.test(subject));
}

/** Commits as markdown bullets, with bodies indented under them. */
export function formatCommits(commits) {
  if (!commits || !commits.length) return "";
  return commits
    .map(({ subject, body, notes }) => {
      let title = subject.trim();
      if (!/^[-*]\s/.test(title)) title = `- ${title}`;
      const extra = [body, notes].map((s) => String(s ?? "").trim()).filter(Boolean).join("\n\n");
      if (!extra) return title;
      const indented = extra.split("\n").map((line) => (line.trim() ? `  ${line}` : "")).join("\n");
      return `${title}\n${indented}`;
    })
    .join("\n");
}

/** Splits release-notes.md into what's above the first version heading and the sections. */
export function parseNotes(text) {
  const src = String(text ?? "").replace(/\r\n/g, "\n");
  const matches = [...src.matchAll(HEADING)];
  const preamble = src.slice(0, matches[0]?.index ?? src.length);
  const sections = matches.map((m, i) => ({
    version: m[1],
    heading: m[0],
    body: src.slice(m.index + m[0].length, matches[i + 1]?.index ?? src.length),
  }));
  return { preamble, sections };
}

/**
 * Moves the draft under a "# v{version}" heading at the top. The draft is the
 * text above the first heading plus any leading sections whose version was
 * never released (a cancelled run, or a version you changed your mind about).
 * With no draft, the commits since the last release fill it.
 * @param {Set<string>} released  Versions that have a tag, without the "v".
 */
export function draftNotes(text, version, released, commitsText = "") {
  const { preamble, sections } = parseNotes(text);
  const firstReleased = sections.findIndex((s) => released.has(s.version));
  const cut = firstReleased === -1 ? sections.length : firstReleased;
  const draft = [preamble, ...sections.slice(0, cut).map((s) => s.body)]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
  const combined = draft
    ? (commitsText && !draft.includes(commitsText) ? `${draft}\n\n${commitsText}` : draft)
    : (commitsText || placeholder(version));
  const rest = sections.slice(cut).map((s) => s.heading + s.body).join("").trim();
  return `# v${version}\n\n${combined}\n${rest ? `\n${rest}\n` : ""}`;
}

/**
 * Cleans the new version's section (comments removed) and returns its notes
 * with the file text to save. Null if the heading is gone.
 */
export function finishNotes(text, version) {
  const { preamble, sections } = parseNotes(text);
  const section = sections.find((s) => s.version === version);
  if (!section) return null;
  const notes = section.body.replace(COMMENTS, "").trim();
  section.body = notes ? `\n\n${notes}\n\n` : "\n\n";
  const out = preamble + sections.map((s) => s.heading + s.body).join("");
  return { notes, text: `${out.trimEnd()}\n` };
}

/** The release body: the notes, then anything the kind adds below them. */
export function releaseBody(notes, suffix = "") {
  const clean = String(notes ?? "").replace(COMMENTS, "").trim();
  return [clean, suffix.trim()].filter(Boolean).join("\n\n") + "\n";
}

/* -- config -- */

/**
 * The editor command for release notes, or null to ask in the terminal.
 * Editors that return straight away get their wait flag added.
 */
export function pickEditor({ configured, env = {}, gitEditor, installed = [] }) {
  // "true" and ":" are how git and some tools say "no editor".
  const usable = (cmd) => Boolean(cmd?.trim()) && !["true", ":"].includes(cmd.trim());
  const program = (cmd) => {
    const trimmed = cmd.trim();
    const first = trimmed.startsWith('"') ? trimmed.slice(1, trimmed.indexOf('"', 1)) : trimmed.split(/\s+/)[0];
    return first.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd)$/, "");
  };
  const explicit = [configured, env.RELEASE_EDITOR, env.LAUNCH_EDITOR].find(usable);
  const generic = [env.VISUAL, env.EDITOR, gitEditor].find(usable);
  const ide = installed[0];
  const found = explicit ?? (generic && program(generic) !== "notepad" ? generic : (ide ?? generic));
  if (!found) return null;
  const command = found.trim();
  const waits = /(^|\s)(-w|--wait)(\s|$)/.test(command);
  return ["zed", "code"].includes(program(command)) && !waits ? `${command} --wait` : command;
}

/** Default config from what the repo has, with release.config.json on top. */
export function config({ pkg, hasVerifyPs1, overrides = {} }) {
  const scripts = pkg?.scripts ?? {};
  const defaults = {
    kind: null,
    branch: "main",
    verify: scripts.verify ? "npm run verify" : hasVerifyPs1 ? "pwsh -NoProfile -File verify.ps1" : null,
    build: scripts.build ? "npm run build -- {tag}" : null,
    workflow: "release.yml",
    editor: null,
    notes: "release-notes.md",
    after: [],
  };
  return { ...defaults, ...overrides };
}
