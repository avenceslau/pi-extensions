import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";

// The first match wins, so a leftover Prettier config does not override the formatter that replaced it.
const JS_FORMATTERS = [
  {
    name: "oxfmt",
    dependency: "oxfmt",
    configs: [".oxfmtrc.json", ".oxfmtrc.jsonc"],
    args: ["--write", "--no-error-on-unmatched-pattern"],
  },
  {
    name: "biome",
    dependency: "@biomejs/biome",
    configs: ["biome.json", "biome.jsonc"],
    args: [
      "format",
      "--write",
      "--files-ignore-unknown=true",
      "--no-errors-on-unmatched",
    ],
  },
  {
    name: "dprint",
    dependency: "dprint",
    configs: ["dprint.json", ".dprint.json", "dprint.jsonc", ".dprint.jsonc"],
    args: ["fmt", "--allow-no-files"],
  },
  {
    name: "prettier",
    dependency: "prettier",
    configs: [
      ".prettierrc",
      ".prettierrc.json",
      ".prettierrc.yaml",
      ".prettierrc.yml",
      ".prettierrc.js",
      ".prettierrc.cjs",
      ".prettierrc.mjs",
      "prettier.config.js",
      "prettier.config.cjs",
      "prettier.config.mjs",
    ],
    args: ["--write", "--ignore-unknown"],
  },
];

const PackageManifestSchema = Type.Object({
  dependencies: Type.Optional(Type.Record(Type.String(), Type.String())),
  devDependencies: Type.Optional(Type.Record(Type.String(), Type.String())),
  scripts: Type.Optional(Type.Record(Type.String(), Type.String())),
});

interface FormatterRun {
  name: string;
  command: string;
  args: string[];
}

async function jsFormatter(
  root: string,
): Promise<(typeof JS_FORMATTERS)[number] | undefined> {
  const manifest: unknown = await readFile(
    join(root, "package.json"),
    "utf8",
  ).then(JSON.parse, () => undefined);

  const {
    dependencies = {},
    devDependencies = {},
    scripts = {},
  } = Value.Check(PackageManifestSchema, manifest) ? manifest : {};

  return JS_FORMATTERS.find((formatter) => {
    return (
      formatter.configs.some((config) => existsSync(join(root, config))) ||
      formatter.dependency in dependencies ||
      formatter.dependency in devDependencies ||
      Object.values(scripts).some((script) =>
        new RegExp(`\\b${formatter.name}\\b`).test(script),
      )
    );
  });
}

// rustfmt defaults to the 2015 edition when run on files outside cargo.
const DEFAULT_RUST_EDITION = "2021";
const MAX_FORMATTER_ERROR_CHARS = 160;
const TRUNCATION_SUFFIX = "...";

const TABLE_HEADER_RE =
  /^\s*(?<open>\[{1,2})\s*(?<name>[^\]]+?)\s*(?<close>\]{1,2})\s*(?:#.*)?$/;
const EDITION_VALUE_RE =
  /^\s*edition\s*=\s*(["'])(?<edition>\d{4})\1\s*(?:#.*)?$/;
const WORKSPACE_PACKAGE_EDITION_RE =
  /^\s*package\s*\.\s*edition\s*=\s*(["'])(?<edition>\d{4})\1\s*(?:#.*)?$/;
const INHERIT_DOTTED_RE = /^\s*edition\s*\.\s*workspace\s*=\s*true\s*(?:#.*)?$/;
const INHERIT_INLINE_RE =
  /^\s*edition\s*=\s*\{[^}]*\bworkspace\s*=\s*true\b[^}]*\}\s*(?:#.*)?$/;
const WORKSPACE_TRUE_RE = /^\s*workspace\s*=\s*true\s*(?:#.*)?$/;

interface CargoManifest {
  hasPackage: boolean;
  packageEdition?: string;
  inheritsWorkspaceEdition: boolean;
  hasWorkspace: boolean;
  workspaceEdition?: string;
}

function parseCargoManifest(content: string): CargoManifest {
  const manifest: CargoManifest = {
    hasPackage: false,
    inheritsWorkspaceEdition: false,
    hasWorkspace: false,
  };
  let section = "";

  for (const line of content.split(/\r?\n/)) {
    const header = TABLE_HEADER_RE.exec(line)?.groups;

    if (header && header.open?.length === header.close?.length) {
      section = (header.name ?? "").replace(/\s*\.\s*/g, ".");

      if (section === "package" || section.startsWith("package.")) {
        manifest.hasPackage = true;
      }

      if (section === "workspace" || section.startsWith("workspace.")) {
        manifest.hasWorkspace = true;
      }

      continue;
    }

    if (section === "package") {
      const edition = EDITION_VALUE_RE.exec(line)?.groups?.edition;

      if (edition) {
        manifest.packageEdition = edition;
      } else if (INHERIT_DOTTED_RE.test(line) || INHERIT_INLINE_RE.test(line)) {
        manifest.inheritsWorkspaceEdition = true;
      }

      continue;
    }

    if (section === "package.edition" && WORKSPACE_TRUE_RE.test(line)) {
      manifest.inheritsWorkspaceEdition = true;
      continue;
    }

    if (section === "workspace.package" || section === "workspace") {
      const pattern =
        section === "workspace"
          ? WORKSPACE_PACKAGE_EDITION_RE
          : EDITION_VALUE_RE;
      const edition = pattern.exec(line)?.groups?.edition;

      if (edition) {
        manifest.workspaceEdition = edition;
      }
    }
  }

  return manifest;
}

function ancestorDirs(root: string, startDir: string): string[] {
  const resolvedRoot = resolve(root);
  const dirs: string[] = [];
  let current = resolve(startDir);

  while (true) {
    const rel = relative(resolvedRoot, current);

    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      break;
    }

    dirs.push(current);

    if (current === resolvedRoot) {
      break;
    }

    const parent = dirname(current);

    if (parent === current) {
      break;
    }

    current = parent;
  }

  return dirs;
}

async function loadCargoManifest(
  dir: string,
  cache: Map<string, Promise<CargoManifest | undefined>>,
): Promise<CargoManifest | undefined> {
  const cached = cache.get(dir);

  if (cached) {
    return cached;
  }

  const manifestPath = join(dir, "Cargo.toml");
  const promise = existsSync(manifestPath)
    ? readFile(manifestPath, "utf8").then(parseCargoManifest, () => undefined)
    : Promise.resolve(undefined);

  cache.set(dir, promise);

  return promise;
}

async function rustEditionForFile(
  root: string,
  file: string,
  cache: Map<string, Promise<CargoManifest | undefined>>,
): Promise<string> {
  const dirs = ancestorDirs(root, dirname(resolve(root, file)));
  let crateIndex = -1;
  let manifest: CargoManifest | undefined;

  for (const [index, dir] of dirs.entries()) {
    manifest = await loadCargoManifest(dir, cache);

    if (manifest) {
      crateIndex = index;
      break;
    }
  }

  if (!manifest) {
    return DEFAULT_RUST_EDITION;
  }

  if (manifest.packageEdition) {
    return manifest.packageEdition;
  }

  if (manifest.inheritsWorkspaceEdition) {
    // Include the crate's own manifest because a non-virtual workspace defines [workspace] and [package] together.
    for (const ancestor of dirs.slice(crateIndex)) {
      const workspace = await loadCargoManifest(ancestor, cache);

      if (workspace?.hasWorkspace) {
        return workspace.workspaceEdition ?? DEFAULT_RUST_EDITION;
      }
    }

    return DEFAULT_RUST_EDITION;
  }

  if (!manifest.hasPackage && manifest.workspaceEdition) {
    return manifest.workspaceEdition;
  }

  return DEFAULT_RUST_EDITION;
}

function firstNonEmptyLine(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();

    if (trimmed) {
      return trimmed;
    }
  }

  return undefined;
}

export function formatterFailureReason(error: unknown): string {
  const details =
    typeof error === "object" && error !== null
      ? (error as {
          code?: unknown;
          killed?: unknown;
          stderr?: unknown;
          stdout?: unknown;
          message?: unknown;
        })
      : undefined;

  if (details?.code === "ENOENT") {
    return "it is not installed";
  }

  const line =
    firstNonEmptyLine(details?.stderr) ??
    firstNonEmptyLine(details?.stdout) ??
    (details?.killed === true ? "it timed out" : undefined) ??
    firstNonEmptyLine(details?.message) ??
    firstNonEmptyLine(String(error)) ??
    "unknown error";

  if (line.length <= MAX_FORMATTER_ERROR_CHARS) {
    return line;
  }

  return `${line.slice(0, MAX_FORMATTER_ERROR_CHARS - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

export async function formatterRuns(
  root: string,
  paths: string[],
): Promise<FormatterRun[]> {
  const files = paths.filter((path) => existsSync(join(root, path)));
  const rust = files.filter((file) => file.endsWith(".rs"));
  const go = files.filter((file) => file.endsWith(".go"));
  const rest = files.filter(
    (file) => !rust.includes(file) && !go.includes(file),
  );
  const runs: FormatterRun[] = [];

  const formatter = rest.length > 0 ? await jsFormatter(root) : undefined;

  if (formatter) {
    const local = join(root, "node_modules", ".bin", formatter.name);
    runs.push({
      name: formatter.name,
      command: existsSync(local) ? local : formatter.name,
      args: [...formatter.args, ...rest],
    });
  }

  if (rust.length > 0) {
    const cache = new Map<string, Promise<CargoManifest | undefined>>();
    const byEdition = new Map<string, string[]>();

    for (const file of rust) {
      const edition = await rustEditionForFile(root, file, cache);
      const group = byEdition.get(edition) ?? [];
      group.push(file);
      byEdition.set(edition, group);
    }

    for (const [edition, editionFiles] of byEdition) {
      runs.push({
        name: "rustfmt",
        command: "rustfmt",
        args: ["--edition", edition, ...editionFiles],
      });
    }
  }

  if (go.length > 0) {
    runs.push({
      name: "gofmt",
      command: "gofmt",
      args: ["-w", ...go],
    });
  }

  return runs;
}
