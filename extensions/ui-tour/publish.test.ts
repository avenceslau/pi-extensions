import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { findReview, publishTour, replaceTourSection } from "./publish.ts";
import {
  invalidateTour,
  readTour,
  type Tour,
  writeTour,
} from "./tour-result.ts";

const FORGES = { "gitlab.example.com": "gitlab" } as const;

test("a first run adds the section after the description", () => {
  const updated = replaceTourSection("Why it changed.", "First");

  assert.match(updated, /^Why it changed\.\n\n<!-- ui-tour:start -->\nFirst\n/);
});

test("a later run replaces the section and keeps the text around it", () => {
  const first = replaceTourSection("Above.", "First");
  const updated = replaceTourSection(`${first}\nBelow.`, "Second");

  assert.equal(updated.match(/ui-tour:start/g)?.length, 1);
  assert.match(updated, /^Above\./);
  assert.match(updated, /Second/);
  assert.match(updated, /Below\.$/);
  assert.doesNotMatch(updated, /First/);
});

test("a description that starts with an indented block keeps its indentation", () => {
  const updated = replaceTourSection("    code\n\nWhy.", "First");

  assert.ok(updated.startsWith("    code\n\nWhy.\n\n<!--"));
});

test("a review can only be named by its number in this repository", async () => {
  await assert.rejects(
    findReview(".", {}, "https://github.com/other/repo/pull/12"),
    /by its number/,
  );
});

test("a saved tour names only its own files", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "ui-tour-saved-"));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const own = (name: string) => join(directory, name);

  const step = {
    title: "Save",
    caption: "Look",
    stills: [own("step-1.png")],
    hasHighlight: true,
  };

  const tour: Tour = {
    title: "Title",
    directory,
    video: own("tour.mp4"),
    contactSheet: own("contact-sheet.png"),
    seconds: 10,
    steps: [step],
    composer: "bloodshot",
    pageErrors: { before: [], after: [] },
    publish: false,
  };

  for (const name of ["tour.mp4", "contact-sheet.png", "step-1.png"]) {
    await writeFile(own(name), name);
  }

  await writeTour(tour);
  assert.deepEqual(await readTour(directory), tour);

  const saved = JSON.parse(await readFile(own("tour-result.json"), "utf8"));

  const saveWithStill = (still: string) =>
    writeFile(
      own("tour-result.json"),
      JSON.stringify({ ...saved, steps: [{ ...step, stills: [still] }] }),
    );

  await writeFile(own("tour-result.json"), JSON.stringify({ steps: [] }));
  await assert.rejects(readTour(directory), /tour-result\.json is not valid/);

  await saveWithStill("/etc/hosts");
  await assert.rejects(readTour(directory), /not part of the tour/);
  await saveWithStill("../step-1.png");
  await assert.rejects(readTour(directory), /not part of the tour/);

  await symlink("/etc/hosts", own("step-2.png"));
  await saveWithStill("step-2.png");
  await assert.rejects(readTour(directory), /not part of the tour/);

  await invalidateTour(directory);
  await assert.rejects(readTour(directory), /ENOENT/);
});

async function repositoryWithFakeForge(
  context: TestContext,
  command: "glab" | "gh",
  origin: string,
  script: string,
) {
  const directory = await mkdtemp(join(tmpdir(), "ui-tour-publish-"));
  const originalPath = process.env["PATH"];

  context.after(async () => {
    process.env["PATH"] = originalPath;
    await rm(directory, { recursive: true, force: true });
  });

  execFileSync("git", ["init", "-q"], { cwd: directory });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: directory });

  const program = join(directory, command);
  await writeFile(program, `#!/bin/sh\ncd "${directory}"\n${script}`);
  await chmod(program, 0o755);
  process.env["PATH"] = `${directory}:${originalPath}`;

  for (const file of ["tour.mp4", "step-1.png"]) {
    await writeFile(join(directory, file), file);
  }

  // SAFETY: publishTour reads only the video and each step's title, caption and stills.
  const tour = {
    video: join(directory, "tour.mp4"),
    steps: [
      {
        title: "Save",
        caption: "A toast appears",
        stills: [join(directory, "step-1.png")],
      },
    ],
  } as Tour;

  return { directory, tour };
}

test("a host nobody configured is refused, not guessed", async (context) => {
  const { directory } = await repositoryWithFakeForge(
    context,
    "glab",
    "https://code.example.com/group/project.git",
    "exit 1",
  );

  await assert.rejects(findReview(directory, FORGES), /add its host/);
});

test("publishing to GitLab uploads the files and updates the description", async (context) => {
  const { directory, tour } = await repositoryWithFakeForge(
    context,
    "glab",
    "https://gitlab.example.com/group/project.git",
    `case "$1 $2" in
  "mr view") echo '{"iid": 7, "web_url": "https://gitlab.example.com/7", "description": "Why"}' ;;
  "api projects/:id/uploads") echo "{\\"markdown\\": \\"![file](/uploads/$(basename "$4"))\\"}" ;;
  "mr update") printf '%s' "$5" > updated ;;
esac`,
  );

  const review = await findReview(directory, FORGES);
  await publishTour(directory, FORGES, review, tour);

  const updated = await readFile(join(directory, "updated"), "utf8");

  assert.match(updated, /^Why\n\n<!-- ui-tour:start -->/);
  assert.match(updated, /!\[file\]\(\/uploads\/tour\.mp4\)/);
  assert.match(
    updated,
    /\*\*1\. Save:\*\* A toast appears\n\n!\[file\]\(\/uploads\/step-1\.png\)/,
  );
});

test("publishing to GitHub links the files from the tour's own branch", async (context) => {
  const { directory, tour } = await repositoryWithFakeForge(
    context,
    "gh",
    "https://github.com/owner/repo.git",
    `echo "$1 $2" >> calls
case "$1 $2" in
  "pr view") echo '{"number": 12, "url": "https://github.com/owner/repo/pull/12", "body": "Why"}' ;;
  "api repos/{owner}/{repo}/git/refs/heads/ui-tour/pr-12") echo "no such branch" >&2; exit 1 ;;
  api*) echo '{"sha": "abc123"}' ;;
  "pr edit") printf '%s' "$5" > updated ;;
esac`,
  );

  const review = await findReview(directory, FORGES);
  await publishTour(directory, FORGES, review, tour);

  const updated = await readFile(join(directory, "updated"), "utf8");
  const calls = await readFile(join(directory, "calls"), "utf8");
  const files = "https://github.com/owner/repo/blob/abc123";

  assert.ok(updated.includes(`[Watch the tour](${files}/tour.mp4?raw=true)`));
  assert.ok(updated.includes(`![step-1.png](${files}/step-1.png?raw=true)`));
  assert.match(calls, /git\/refs\n/, "creates the branch when it is missing");
});
