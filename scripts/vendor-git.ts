import { existsSync } from "node:fs";
/**
 * Vendors build outputs of a git-hosted monorepo into this repo.
 *
 * Clones `repoUrl` at `ref`, installs dependencies once at the clone root, runs
 * each package's build in its own directory, and copies the chosen outputs
 * under `outRoot`. Nothing is written until every package has built, so a
 * failed build leaves the repo untouched.
 *
 * Outputs are staged first. Each JS/TS file gets a banner after any shebang,
 * then `transform` runs (for import rewrites), then the stage is written to
 * `outRoot`, replacing each output directory wholesale so no stale chunk survives.
 *
 * In `checkOnly` mode nothing is written. An error is thrown when any staged
 * file is missing from `outRoot`, differs in content, or when `outRoot` holds
 * a file the vendoring does not produce, so CI can catch a stale vendor.
 *
 * Errors are thrown, never swallowed: callers decide how to report them.
 */
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export interface VendorOutput {
  /** Path inside the package directory, a file or a directory */
  from: string;
  /** Path under `outRoot` for this output, e.g. `"core/dist"` */
  to: string;
}

export interface VendorPackage {
  /** Package directory inside the clone, e.g. `"mcp/comms/core"` */
  dir: string;
  /** Command run in that directory, e.g. `["bun", "run", "build"]` */
  build: string[];
  /** What to keep from the build */
  outputs: VendorOutput[];
}

export interface VendorOptions {
  /** Git URL to clone */
  repoUrl: string;
  /** Commit SHA, tag, or branch to vendor */
  ref: string;
  /** Run once at the clone root so every build can resolve dependencies */
  installCommand: string[];
  /** Packages to build and copy */
  packages: VendorPackage[];
  /** Absolute directory the outputs are written under */
  outRoot: string;
  /** Header for each JS/TS file; the commit is known only after cloning */
  banner: (commit: string) => string;
  /** Rewrites a staged file's text, given its path relative to `outRoot` */
  transform?: (relativePath: string, text: string) => string;
  /** Write nothing; throw when `outRoot` is not the vendoring of `ref` */
  checkOnly?: boolean;
  /**
   * Scratch directory for the clone and staging. Bundlers hash chunk names from
   * absolute module paths, so a fixed directory keeps names stable across runs.
   * Default: a fresh temp directory.
   */
  workDir?: string;
  /** Progress logger. Default: `console.log` */
  log?: (message: string) => void;
}

export interface VendorResult {
  commit: string;
  status: "written" | "up-to-date";
}

/** An empty directory at `dir`, replacing whatever was there */
const resetDir = async (dir: string) => {
  await rm(dir, { force: true, recursive: true });
  await mkdir(dir, { recursive: true });

  return dir;
};

const CODE_FILE = /\.(?:[cm]?js|ts)$/u;
const DECLARATION_FILE = /\.d\.[cm]?ts$/u;

/** Same tokens in any order: the declarations, which is what the check compares */
const declarationTokens = (text: string) =>
  (text.match(/"[^"]*"|[\w$.]+|\S/gu) ?? []).toSorted().join(" ");

/**
 * Bundlers write `// <path>` module comments relative to the cwd, which names the
 * throwaway clone directory, and for inlined dependencies, layout-specific
 * `node_modules` paths. Strip both so a re-vendor is byte-stable.
 */
const stripCloneLocation = (text: string) =>
  text
    .replaceAll(/^\/\/ \S*vendor-[\w]+\/clone\//gmu, "// ")
    .replaceAll(/^\/\/ .*node_modules\/.*\n/gmu, "");

const run = (command: string[], cwd: string) => {
  const result = Bun.spawnSync(command, {
    cwd,
    stderr: "inherit",
    stdout: "pipe",
  });
  if (result.exitCode !== 0)
    throw new Error(`${command.join(" ")} failed in ${cwd}`);

  return result.stdout.toString().trim();
};

/**
 * Relative paths of every file under `dir`, sorted. A single file yields `""`,
 * so `path.join(dir, "")` addresses it.
 */
const listFiles = async (dir: string): Promise<string[]> => {
  if (!existsSync(dir)) return [];
  if ((await stat(dir)).isFile()) return [""];
  const files: string[] = [];
  for await (const file of new Bun.Glob("**/*").scan({
    cwd: dir,
    dot: true,
    onlyFiles: true,
  })) {
    files.push(file);
  }

  return files.toSorted();
};

/** Keeps a shebang on line 1, then puts the banner ahead of the code */
const withBanner = (text: string, banner: string) => {
  if (!text.startsWith("#!")) return banner + text;
  const end = text.indexOf("\n") + 1;

  return text.slice(0, end) + banner + text.slice(end);
};

const stageOutputs = async (
  clone: string,
  packages: VendorPackage[],
  stage: string,
  log: (message: string) => void
) => {
  for (const pkg of packages) {
    const packageDir = path.join(clone, pkg.dir);
    log(`building ${pkg.dir}`);
    run(pkg.build, packageDir);
    for (const output of pkg.outputs) {
      const from = path.join(packageDir, output.from);
      if (!existsSync(from))
        throw new Error(`${pkg.dir}: build did not produce ${output.from}`);
      await cp(from, path.join(stage, output.to), { recursive: true });
    }
  }
};

/** Verify `outRoot/<to>` matches `stage/<to>` file-for-file, with nothing extra */
const verify = async (
  stage: string,
  outRoot: string,
  to: string,
  ref: string
) => {
  const expected = await listFiles(path.join(stage, to));
  const actual = await listFiles(path.join(outRoot, to));
  const label = path.join(path.relative(process.cwd(), outRoot), to);
  const hint = `re-run the vendor script for ${ref} and review the diff`;

  const missing = expected.filter((file) => !actual.includes(file));
  if (missing.length > 0)
    throw new Error(`${label} is missing ${missing[0]} — ${hint}`);

  const extra = actual.filter((file) => !expected.includes(file));
  if (extra.length > 0)
    throw new Error(
      `${label} has ${extra[0]} the vendoring does not produce — ${hint}`
    );

  for (const file of expected) {
    const [want, have] = await Promise.all([
      readFile(path.join(stage, to, file), "utf-8"),
      readFile(path.join(outRoot, to, file), "utf-8"),
    ]);
    // Declaration emitters order union members differently from run to run, so
    // declarations compare as token multisets. Code files compare byte for byte.
    const comparable = DECLARATION_FILE.test(file)
      ? declarationTokens
      : (text: string) => text;
    if (comparable(want) !== comparable(have))
      throw new Error(`${label}/${file} differs from ${ref} — ${hint}`);
  }
};

export const vendorFromGit = async (
  options: VendorOptions
): Promise<VendorResult> => {
  const {
    repoUrl,
    ref,
    installCommand,
    packages,
    outRoot,
    banner,
    transform = (_relativePath: string, text: string) => text,
    checkOnly = false,
    workDir,
    log = console.log,
  } = options;

  const work = workDir
    ? await resetDir(workDir)
    : await mkdtemp(path.join(tmpdir(), "vendor-"));
  try {
    const clone = path.join(work, "clone");
    const stage = path.join(work, "stage");

    // Blobless partial clone: cheap history, so any ref (SHA, tag, or branch) checks out
    run(
      [
        "git",
        "clone",
        "--quiet",
        "--filter=blob:none",
        "--no-checkout",
        repoUrl,
        clone,
      ],
      work
    );
    run(["git", "checkout", "--quiet", ref], clone);
    const commit = run(["git", "rev-parse", "HEAD"], clone);

    run(installCommand, clone);
    await stageOutputs(clone, packages, stage, log);

    const header = banner(commit);
    for (const { to } of packages.flatMap((pkg) => pkg.outputs)) {
      for (const file of await listFiles(path.join(stage, to))) {
        if (!CODE_FILE.test(file)) continue;
        const staged = path.join(stage, to, file);
        const relativePath = path.join(to, file);

        const text = stripCloneLocation(await readFile(staged, "utf-8"));
        await writeFile(
          staged,
          withBanner(transform(relativePath, text), header)
        );
      }
    }

    const outputs = packages.flatMap((pkg) => pkg.outputs.map(({ to }) => to));
    if (checkOnly) {
      for (const to of outputs) await verify(stage, outRoot, to, ref);
      log(`${repoUrl}@${commit} is up to date`);

      return { commit, status: "up-to-date" };
    }

    for (const to of outputs) {
      await rm(path.join(outRoot, to), { force: true, recursive: true });
      await cp(path.join(stage, to), path.join(outRoot, to), {
        recursive: true,
      });
    }
    log(`Vendored ${repoUrl}@${commit} to ${outRoot}`);

    return { commit, status: "written" };
  } finally {
    await rm(work, { force: true, recursive: true });
  }
};
