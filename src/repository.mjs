import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function run(command, args, cwd, timeout = 30_000) {
  try { return (await exec(command, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024 })).stdout.trim(); }
  catch (error) { throw new Error(error.stderr?.trim() || error.message); }
}

export async function gitCommonDir(cwd = process.cwd()) {
  try { return await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, 10_000); }
  catch { return null; }
}

export async function checkout(cwd = process.cwd()) {
  const [root, commonDir, branch, head, status] = await Promise.all([
    run("git", ["rev-parse", "--show-toplevel"], cwd),
    run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd),
    run("git", ["branch", "--show-current"], cwd),
    run("git", ["rev-parse", "HEAD"], cwd),
    run("git", ["status", "--porcelain"], cwd)
  ]);
  return { root, commonDir, branch: branch || "HEAD", head, dirty: Boolean(status) };
}

async function assertProjectCheckout(project, state) {
  const configuredCommonDir = await gitCommonDir(project.repoPath);
  if (!configuredCommonDir || state.commonDir !== configuredCommonDir) {
    throw new Error(`Checkout ${state.root} does not belong to project repository ${project.repoPath}`);
  }
}

export async function projectForCheckout(projects, cwd = process.cwd()) {
  const current = await gitCommonDir(cwd);
  if (!current) return null;
  for (const project of projects) {
    const projectCommon = project.commonDir || await gitCommonDir(project.repoPath);
    if (projectCommon && projectCommon === current) return project;
  }
  return null;
}

export async function crrTarget(project, cwd = process.cwd()) {
  const state = await checkout(cwd);
  await assertProjectCheckout(project, state);
  const tree = await run("git", ["write-tree"], state.root);
  const diff = await run("git", ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--find-renames", "--stat"], state.root);
  if (!diff) throw new Error("CRR requires a non-empty staged diff");
  const untracked = await run("git", ["ls-files", "--others", "--exclude-standard"], state.root);
  return {
    kind: "crr",
    project: project.id,
    head: state.head,
    baseHead: state.head,
    tree,
    hasUntracked: Boolean(untracked),
    branch: state.branch,
    repoRoot: state.root,
    commonDir: state.commonDir
  };
}

export async function mrrTarget(project, cwd = process.cwd()) {
  const state = await checkout(cwd);
  await assertProjectCheckout(project, state);
  const baseBranch = project.baseBranch || "main";
  const branch = state.branch;
  if (branch === "HEAD") throw new Error("MRR requires a named feature branch (checkout is in detached HEAD state)");
  if (branch === baseBranch) throw new Error(`MRR runs on a feature branch, not ${baseBranch}`);
  const head = state.head;
  const base = `refs/remotes/origin/${baseBranch}`;
  const baseHead = await run("git", ["merge-base", base, head], state.root);
  if (baseHead === head) throw new Error(`MRR requires a non-empty branch diff from origin/${baseBranch}`);
  return { kind: "mrr", project: project.id, branch, head, baseHead, baseBranch, repoRoot: state.root, commonDir: state.commonDir };
}

export async function diffInventory(target) {
  const range = target.kind === "crr" ? [target.baseHead, target.tree] : [target.baseHead, target.head];
  const output = await run("git", ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "--find-renames", ...range, "--"], target.repoRoot);
  let additions = 0;
  let deletions = 0;
  const files = [];
  for (const line of output.split("\n").filter(Boolean)) {
    const [added, deleted, ...name] = line.split("\t");
    additions += Number(added) || 0;
    deletions += Number(deleted) || 0;
    files.push(name.join("\t"));
  }
  return { files, additions, deletions };
}

export async function commitLog(repoRoot, baseHead, head, maxChars = 12_000) {
  try {
    const text = await run("git", ["log", "--reverse", "--format=%h %s%n%b", `${baseHead}..${head}`], repoRoot);
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (truncated)` : text;
  } catch {
    return "";
  }
}

export async function readMergeRules(repoRoot) {
  try { return (await readFile(path.join(repoRoot, "merge-ready-review.md"), "utf8")).trim(); }
  catch { return null; }
}

export async function pullRequest(project, selector, cwd = process.cwd(), { ghBin = "gh" } = {}) {
  if (!selector) throw new Error("Branch or pull request number is required");
  const args = ["pr", "view", String(selector), "--json", "number,state,isDraft,headRefName,headRefOid,baseRefName,statusCheckRollup"];
  if (project.githubRepo) args.push("--repo", project.githubRepo);
  const pr = JSON.parse(await run(ghBin, args, cwd));
  return { ...pr, reviewThreads: await reviewThreads(project, pr.number, cwd, { ghBin }) };
}

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){viewer{login}repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){totalCount nodes{isResolved path line originalLine comments(first:100){totalCount nodes{author{__typename login}body}}}}}}}`;

function isBotAuthor(author) {
  const login = author?.login || "";
  return author?.__typename === "Bot" || /\[bot\]$/i.test(login);
}

export async function reviewThreads(project, number, cwd = process.cwd(), { ghBin = "gh" } = {}) {
  const slug = project.githubRepo || (await run(ghBin, ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], cwd)).trim();
  const [owner, name] = slug.split("/");
  const data = JSON.parse(await run(ghBin, ["api", "graphql", "-f", `query=${THREADS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${number}`], cwd));
  const viewer = data.data?.viewer?.login || null;
  const threads = data.data.repository.pullRequest.reviewThreads;
  if (threads.totalCount > threads.nodes.length) throw new Error(`PR #${number} has ${threads.totalCount} review threads; Field Report reads the first ${threads.nodes.length}`);
  return threads.nodes.map((thread) => {
    const nodes = thread.comments?.nodes || [];
    const first = nodes[0] || {};
    const last = nodes[nodes.length - 1] || first;
    const commentCount = thread.comments?.totalCount ?? nodes.length;
    const author = first.author?.login || "unknown";
    const openerType = isBotAuthor(first.author) ? "Bot" : "User";
    // Any comment from a person (including a reply inside a bot-opened thread)
    // makes the thread human-owned so it is never resolved silently (C3, 1c0de7a:docs/fr-workflow.md:65).
    const hasHumanComment = commentCount > nodes.length || nodes.some((comment) => !isBotAuthor(comment.author));
    const botOnly = nodes.length > 0 && !hasHumanComment;
    const lastAuthor = last.author?.login || author;
    return {
      resolved: Boolean(thread.isResolved),
      path: thread.path,
      line: thread.line ?? thread.originalLine ?? null,
      author,
      openerType,
      hasHumanComment,
      botOnly,
      commentCount,
      lastAuthor,
      viewerRepliedLast: Boolean(viewer && commentCount > 1 && commentCount <= nodes.length && lastAuthor === viewer),
      body: first.body || ""
    };
  });
}

// Recorded heads strictly within baseHead..head (or ancestors of head when
// baseHead is omitted), mapped to how many commits behind head they are.
// Bounding to baseHead..head ensures a reused branch name never inherits GOs
// from an earlier branch that was already merged into base.
export async function ancestorHeads(repoRoot, heads, head, baseHead = null) {
  if (baseHead) {
    try {
      const out = await run("git", ["rev-list", `${baseHead}..${head}`], repoRoot);
      const commits = out ? out.split("\n").filter(Boolean) : [];
      const result = new Map();
      commits.forEach((sha, index) => result.set(sha, index));
      if (!result.has(head)) result.set(head, 0);
      return result;
    } catch {
      return new Map([[head, 0]]);
    }
  }
  const result = new Map([[head, 0]]);
  await Promise.all([...new Set(heads)].filter((item) => item && item !== head).map(async (item) => {
    try {
      await exec("git", ["merge-base", "--is-ancestor", item, head], { cwd: repoRoot, timeout: 10_000 });
      result.set(item, Number(await run("git", ["rev-list", "--count", `${item}..${head}`], repoRoot)));
    } catch {}
  }));
  return result;
}
