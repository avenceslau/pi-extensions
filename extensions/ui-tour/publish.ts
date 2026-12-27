import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Type } from "typebox";
import { targetForRemote } from "../pr/index.ts";
import type { Forge } from "../shared/config-types.ts";
import { parseJson } from "./parse-json.ts";
import { runText } from "./run-command.ts";
import type { Tour } from "./tour-result.ts";

const SECTION_START = "<!-- ui-tour:start -->";
const SECTION_END = "<!-- ui-tour:end -->";

export interface Review {
  forge: Forge;
  number: number;
  url: string;
  description: string;
}

interface UploadedFile {
  markdown: string;
}

const GithubReviewSchema = Type.Object({
  number: Type.Integer(),
  url: Type.String(),
  body: Type.String(),
});

const GitlabReviewSchema = Type.Object({
  iid: Type.Integer(),
  web_url: Type.String(),
  description: Type.Union([Type.String(), Type.Null()]),
});

const GitlabUploadSchema = Type.Object({ markdown: Type.String() });

const GithubObjectSchema = Type.Object({ sha: Type.String() });

/** A blob, tree or commit, as the GitHub API takes it. */
interface TreeEntry {
  path: string;
  mode: string;
  type: "blob";
  sha: string;
}

type GitObject =
  | { content: string; encoding: "base64" }
  | { tree: TreeEntry[] }
  | { message: string; tree: string };

export function hasTourSection(description: string): boolean {
  return description.includes(SECTION_START);
}

export function replaceTourSection(
  description: string,
  section: string,
): string {
  const block = `${SECTION_START}\n${section.trim()}\n${SECTION_END}`;
  const start = description.indexOf(SECTION_START);
  const end = description.indexOf(SECTION_END, start);

  if (start === -1 || end === -1) {
    return description.trim() === ""
      ? `${block}\n`
      : `${description.trimEnd()}\n\n${block}\n`;
  }

  return (
    description.slice(0, start) +
    block +
    description.slice(end + SECTION_END.length)
  );
}

export function tourSection(
  tour: Tour,
  video: UploadedFile,
  stills: UploadedFile[],
): string {
  const remaining = stills.map(({ markdown }) => markdown);

  const steps = tour.steps.map((step, index) => {
    const images = remaining.splice(0, step.stills.length);

    return [`**${index + 1}. ${step.title}:** ${step.caption}`, ...images].join(
      "\n\n",
    );
  });

  return ["## UI tour", video.markdown, ...steps].join("\n\n");
}

async function forgeOf(
  repository: string,
  forges: Record<string, Forge>,
): Promise<Forge> {
  const remote = await runText("git", ["remote", "get-url", "origin"], {
    cwd: repository,
  }).catch(() => {
    throw new Error("The repository has no origin remote to publish to");
  });

  const target = targetForRemote(remote, forges);

  if (!target) {
    throw new Error(
      "The origin remote is not on GitHub or GitLab; add its host under forges in ~/.pi/agent/pi-extensions.ts",
    );
  }

  return target.forge;
}

export async function findReview(
  repository: string,
  forges: Record<string, Forge>,
  reviewNumber?: string,
): Promise<Review> {
  // An address could name another repository, but the upload goes to this one.
  if (reviewNumber !== undefined && !/^\d+$/.test(reviewNumber)) {
    throw new Error("Name the review by its number in this repository");
  }

  const forge = await forgeOf(repository, forges);
  const selectors = reviewNumber ? [reviewNumber] : [];
  const cwd = repository;

  if (forge === "github") {
    const output = await runText(
      "gh",
      ["pr", "view", ...selectors, "--json", "number,url,body"],
      { cwd },
    );

    const { number, url, body } = parseJson(
      GithubReviewSchema,
      output,
      "The answer of gh pr view",
    );

    return { forge, number, url, description: body };
  }

  const output = await runText(
    "glab",
    ["mr", "view", ...selectors, "--output", "json"],
    { cwd },
  );

  const { iid, web_url, description } = parseJson(
    GitlabReviewSchema,
    output,
    "The answer of glab mr view",
  );

  return { forge, number: iid, url: web_url, description: description ?? "" };
}

async function uploadToGitlab(
  repository: string,
  file: string,
): Promise<UploadedFile> {
  const output = await runText(
    "glab",
    ["api", "projects/:id/uploads", "--form", `file=@${file}`],
    { cwd: repository },
  );

  return parseJson(GitlabUploadSchema, output, "The answer of glab api");
}

/**
 * GitHub has no upload API for pull request files, so they go into a commit
 * without history on a branch of their own, which each run replaces.
 */
async function uploadToGithub(
  repository: string,
  review: Review,
  files: string[],
): Promise<UploadedFile[]> {
  const api = (path: string, ...args: string[]) =>
    runText("gh", ["api", `repos/{owner}/{repo}/${path}`, ...args], {
      cwd: repository,
    });

  const createObject = async (kind: string, content: GitObject) => {
    const output = await withJsonInput(content, (input) =>
      api(`git/${kind}`, "--input", input),
    );

    return parseJson(GithubObjectSchema, output, "The answer of gh api").sha;
  };

  const entries: TreeEntry[] = [];

  for (const file of files) {
    const content = await readFile(file, "base64");

    entries.push({
      path: basename(file),
      mode: "100644",
      type: "blob",
      sha: await createObject("blobs", { content, encoding: "base64" }),
    });
  }

  const commit = await createObject("commits", {
    message: `UI tour for #${review.number}`,
    tree: await createObject("trees", { tree: entries }),
  });

  const branch = `ui-tour/pr-${review.number}`;

  try {
    await api(
      `git/refs/heads/${branch}`,
      "-X",
      "PATCH",
      "-f",
      `sha=${commit}`,
      "-F",
      "force=true",
    );
  } catch {
    // The branch does not exist before the first tour of a pull request.
    await api(
      "git/refs",
      "-f",
      `ref=refs/heads/${branch}`,
      "-f",
      `sha=${commit}`,
    );
  }

  const base = review.url.replace(/\/pull\/\d+.*$/, "");

  return files.map((file) => {
    const name = basename(file);
    const url = `${base}/blob/${commit}/${name}?raw=true`;

    return {
      markdown: name.endsWith(".mp4")
        ? `[Watch the tour](${url})`
        : `![${name}](${url})`,
    };
  });
}

async function withJsonInput<Result>(
  content: GitObject,
  use: (path: string) => Promise<Result>,
): Promise<Result> {
  const directory = await mkdtemp(join(tmpdir(), "ui-tour-upload-"));

  try {
    const path = join(directory, "input.json");
    await writeFile(path, JSON.stringify(content));

    return await use(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function upload(
  repository: string,
  review: Review,
  files: string[],
): Promise<UploadedFile[]> {
  if (review.forge === "github") {
    return uploadToGithub(repository, review, files);
  }

  const uploaded: UploadedFile[] = [];

  for (const file of files) {
    uploaded.push(await uploadToGitlab(repository, file));
  }

  return uploaded;
}

/** Uploads the tour and adds it to the review's description. The caller must have asked first. */
export async function publishTour(
  repository: string,
  forges: Record<string, Forge>,
  review: Review,
  tour: Tour,
): Promise<void> {
  const files = [tour.video, ...tour.steps.flatMap(({ stills }) => stills)];
  const [video, ...stills] = await upload(repository, review, files);

  if (!video) {
    throw new Error("The video was not uploaded");
  }

  // Read again, because someone may have edited the description during the upload.
  const number = String(review.number);
  const { description } = await findReview(repository, forges, number);

  const updated = replaceTourSection(
    description,
    tourSection(tour, video, stills),
  );

  const [command, args] =
    review.forge === "github"
      ? (["gh", ["pr", "edit", number, "--body", updated]] as const)
      : (["glab", ["mr", "update", number, "--description", updated]] as const);

  await runText(command, [...args], { cwd: repository });
}
