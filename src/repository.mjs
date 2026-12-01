import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function run(command, args, cwd, timeout = 30_000) {
  try { return (await exec(command, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024 })).stdout.trim(); }
  catch (error) { throw new Error(error.stderr?.trim() || error.message); }
}

// The shared git dir: every worktree of one repository has the same one.
export async function gitCommonDir(cwd) {
  try { return await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, 10_000); }
  catch { return null; }
}

// The branch checked out at cwd, or null (detached, or not a repository).
export async function branchAt(cwd) {
  try { return (await run("git", ["branch", "--show-current"], cwd, 10_000)) || null; }
  catch { return null; }
}

// The registered project whose repository contains cwd, or null.
export async function projectFor(projects, cwd) {
  const current = await gitCommonDir(cwd);
  if (!current) return null;
  for (const project of projects) if (await gitCommonDir(project.repoPath) === current) return project;
  return null;
}

export async function checkout(cwd = process.cwd()) {
  const [root, branch, head, status] = await Promise.all([
    run("git", ["rev-parse", "--show-toplevel"], cwd),
    run("git", ["branch", "--show-current"], cwd),
    run("git", ["rev-parse", "HEAD"], cwd),
    run("git", ["status", "--porcelain"], cwd)
  ]);
  if (!branch) throw new Error("Field Report works on a branch; this checkout has a detached HEAD");
  return { root, branch, head, dirty: Boolean(status) };
}

// The tree git would commit now.
export async function stagedTree(cwd = process.cwd()) {
  return run("git", ["write-tree"], (await checkout(cwd)).root);
}

// CRR reviews the staged tree against HEAD.
export async function crrTarget(cwd = process.cwd()) {
  const state = await checkout(cwd);
  const diff = await run("git", ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--stat"], state.root);
  if (!diff) throw new Error("CRR needs a staged diff; git add the changes first");
  const tree = await run("git", ["write-tree"], state.root);
  return { kind: "crr", branch: state.branch, head: state.head, baseHead: state.head, tree, repoRoot: state.root };
}

export async function mergeBase(project, head, repoRoot) {
  const base = `refs/remotes/origin/${project.baseBranch}`;
  if (!(await exec("git", ["rev-parse", "--verify", "--quiet", base], { cwd: repoRoot }).then(() => true, () => false))) {
    throw new Error(`MRR needs origin/${project.baseBranch} to compare against: add an origin remote and run git fetch`);
  }
  return run("git", ["merge-base", base, head], repoRoot);
}

// MRR reviews HEAD against its merge base with origin/<base>.
export async function mrrTarget(project, cwd = process.cwd()) {
  const state = await checkout(cwd);
  const baseHead = await mergeBase(project, state.head, state.root);
  if (baseHead === state.head) throw new Error(`MRR needs commits on ${state.branch} beyond origin/${project.baseBranch}`);
  return { kind: "mrr", branch: state.branch, head: state.head, baseHead, repoRoot: state.root };
}

export function inspectCommand(target) {
  return `git diff --no-ext-diff --no-textconv ${target.baseHead} ${target.tree || target.head} --`;
}

// The exact change under review, as text for the brief.
export async function diffText(target) {
  try { return (await exec("git", ["diff", "--no-ext-diff", "--no-textconv", "--find-renames", target.baseHead, target.tree || target.head, "--"], { cwd: target.repoRoot, timeout: 60_000, maxBuffer: 256 * 1024 * 1024 })).stdout; }
  catch (error) { throw new Error(error.stderr?.trim() || error.message); }
}

// Lines added plus removed between two commits.
export async function linesChanged(repoRoot, from, to) {
  const output = await run("git", ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "--find-renames", from, to, "--"], repoRoot);
  return output.split("\n").filter(Boolean).reduce((sum, line) => sum + (Number(line.split("\t")[0]) || 0) + (Number(line.split("\t")[1]) || 0), 0);
}

export async function diffInventory(target) {
  const output = await run("git", ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "--find-renames", target.baseHead, target.tree || target.head, "--"], target.repoRoot);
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

// A fresh shallow clone of the target's branch at <dir>/repo, for first-use.
// It refuses a clone whose HEAD isn't the reviewed head.
export async function cloneHead(target, dir) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const repo = path.join(dir, "repo");
  await run("git", ["clone", "-q", "--depth", "1", "--single-branch", "--branch", target.branch, `file://${target.repoRoot}`, repo], dir, 120_000);
  // No way back: without an origin, nothing in the sandbox can push to the real repository.
  await run("git", ["remote", "remove", "origin"], repo);
  const head = await run("git", ["rev-parse", "HEAD"], repo);
  if (head !== target.head) throw new Error(`The first-use clone is at ${head.slice(0, 12)}, not the reviewed head ${target.head.slice(0, 12)}`);
  return dir;
}

// The branch's open pull request, whose description is the spec, or null.
export async function openPullRequest(project, branch, cwd = process.cwd()) {
  const args = ["pr", "list", "--head", branch, "--state", "open", "--json", "number,body", "--limit", "1"];
  if (project.githubRepo) args.push("--repo", project.githubRepo);
  const [pr] = JSON.parse(await run("gh", args, cwd));
  return pr ? { number: pr.number, body: pr.body || "" } : null;
}

// Commits in baseHead..head (HEAD itself included), mapped to how far behind
// HEAD each is. A seat's review of one of them carries forward. Bounding the
// walk by the merge base keeps a reused branch name from inheriting reviews
// of work that was already merged.
export async function ancestorHeads(repoRoot, head, baseHead) {
  const commits = (await run("git", ["rev-list", "--topo-order", `${baseHead}..${head}`], repoRoot)).split("\n").filter(Boolean);
  const result = new Map(commits.map((sha, index) => [sha, index]));
  result.set(head, 0);
  return result;
}

export async function pullRequest(project, branch, cwd = process.cwd()) {
  const args = ["pr", "view", branch, "--json", "number,state,isDraft,headRefName,headRefOid,baseRefName,statusCheckRollup"];
  if (project.githubRepo) args.push("--repo", project.githubRepo);
  const pr = JSON.parse(await run("gh", args, cwd));
  return { ...pr, reviewThreads: await reviewThreads(project, pr.number, cwd) };
}

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){totalCount nodes{isResolved path line originalLine comments(first:1){nodes{author{login} body}}}}}}}`;

// Review threads (bots and humans), which gh pr view does not expose.
export async function reviewThreads(project, number, cwd = process.cwd()) {
  const slug = project.githubRepo || await run("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], cwd);
  const [owner, name] = slug.split("/");
  const data = JSON.parse(await run("gh", ["api", "graphql", "-f", `query=${THREADS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${number}`], cwd));
  const threads = data.data.repository.pullRequest.reviewThreads;
  if (threads.totalCount > threads.nodes.length) throw new Error(`PR #${number} has ${threads.totalCount} review threads; Field Report reads the first ${threads.nodes.length}`);
  return threads.nodes.map((thread) => {
    const first = thread.comments.nodes[0] || {};
    return { resolved: thread.isResolved, path: thread.path, line: thread.line ?? thread.originalLine ?? null, author: first.author?.login || "unknown", body: first.body || "" };
  });
}
