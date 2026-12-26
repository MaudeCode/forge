// Which version a finished ticket shipped in, and what a match between a report and a ticket therefore means.
// Every fact comes from Git, GitHub releases and the intake bridge's own metadata; no model output reaches this file.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { commitKey, sharedReads } from './read-cache.ts';
import { safeError } from './log.ts';
import type { Project } from './config.ts';
import type { Ticket } from './tracker.ts';
import type { Inbox, TriageOptions } from './triage.ts';
import type { Release } from './github-client.ts';

const exec = promisify(execFile);
const NOTES = 'changelog.d', TAGS = 'refs/forge/release-tags';
const NUMBER = '(?:0|[1-9]\\d{0,8})', VERSION = `${NUMBER}\\.${NUMBER}\\.${NUMBER}`, BUILD = `${NUMBER}(?:\\.${NUMBER})*`;
const STABLE_TAG = new RegExp(`^v(${VERSION})$`);
const REPORTED_VERSION = new RegExp(`^(${VERSION})(?: \\((${BUILD})\\))?$`), REPORTED_BUILD = new RegExp(`^${BUILD}$`);
// The shared release tooling ends a release's notes with the version's newest build; that build's commit can be later than the tag.
const BUILD_RECORD = /<!-- testflight-build:(\d+(?:\.\d+)*) ([0-9a-f]{40}) -->\s*$/;

/** `build` is set on a fix that came in a rebuild of the version, and on a report that names its build. */
export type Version = { version: string; build?: string };
export type FixedIn = Version | 'unreleased' | null;
/** The newest stable version, and the lowest one with a build that contains a ticket's release note. */
export type Releases = { newest: string | null; fixedIn(key: string | undefined): FixedIn };
export const NO_RELEASES: Releases = { newest: null, fixedIn: () => null };
export const versionText = ({ version, build }: Version) => build ? `${version} (${build})` : version;

const compare = (a: string, b: string) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/**
 * Dates every release note at `commit`. A repository without notes or stable tags has nothing to date, and GitHub is not
 * asked. Throws when tags, releases or a recorded build cannot be read: a tag alone would date a rebuild's fix too late.
 */
export async function readReleases(repoPath: string, commit: string, published: () => Promise<Release[]>): Promise<Releases> {
  const run = async (args: string[], input?: string[]) => {
    const pending = exec('git', ['-C', repoPath, ...args], { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    // A failed Git command can close the pipe before consuming all the refs.
    let writeError: Error | undefined;
    if (input) pending.child.stdin?.on('error', error => { writeError = error; }).end(input.join('\n') + '\n');
    const { stdout } = await pending;
    if (writeError) throw writeError;
    return stdout;
  };
  const git = (...args: string[]) => run(args);
  const notes = new Set((await git('ls-tree', '-r', '-z', '--full-tree', '--name-only', commit, '--', `${NOTES}/`)).split('\0').filter(Boolean));
  if (!notes.size) return NO_RELEASES;
  // Forge keeps its own copy of the remote's tags, so a moved or deleted one is followed without touching the checkout's.
  await git('fetch', '--quiet', '--no-write-fetch-head', '--no-tags', '--prune', 'origin', `+refs/tags/v*:${TAGS}/v*`);
  // GitHub's pre-release flag marks beta distribution, not the version, so only the tag's own name decides what is stable.
  const versions = (await git('for-each-ref', '--format=%(refname:lstrip=3)', TAGS)).split('\n').flatMap(tag => STABLE_TAG.exec(tag)?.[1] ?? []).toSorted(compare);
  if (!versions.length) return NO_RELEASES;
  const bodies = new Map((await published()).filter(release => !release.isDraft).map(release => [release.tagName, release.description ?? '']));
  // Rank release tips by version, with a tag before its rebuild. Peel annotated tags and
  // check all recorded builds together, fetching missing objects in one request.
  const tips: { ref: string; version: Version }[] = [];
  for (const version of versions) {
    tips.push({ ref: `${TAGS}/v${version}`, version: { version } });
    const body = bodies.get(`v${version}`) ?? '', record = BUILD_RECORD.exec(body);
    if (!record && body.includes('<!-- testflight-build:')) throw new Error(`v${version} has an invalid build record`);
    if (record) tips.push({ ref: record[2], version: { version, build: record[1] } });
  }
  const resolve = async () => (await run(['cat-file', '--batch-check=%(objectname)'], tips.map(tip => `${tip.ref}^{commit}`))).trim().split('\n');
  let commits = await resolve();
  const missing = tips.filter((tip, i) => tip.version.build && commits[i]?.endsWith(' missing')).map(tip => tip.ref);
  if (missing.length) {
    await run(['fetch', '--quiet', '--no-write-fetch-head', '--no-tags', '--stdin', 'origin'], missing);
    commits = await resolve();
  }
  if (commits.length !== tips.length || commits.some(sha => !/^[0-9a-f]{40,64}$/.test(sha))) throw new Error('Cannot resolve release commits');
  // Topological order visits every child before its parents, so the minimum rank
  // reaching a commit is final when we propagate it, including across merges.
  const ranks = new Map<string, number>();
  const mark = (sha: string, rank: number) => ranks.set(sha, Math.min(rank, ranks.get(sha) ?? Infinity));
  commits.forEach(mark);
  const history = await run(['rev-list', '--topo-order', '--parents', '--stdin'], [...ranks.keys()]);
  for (const line of history.trim().split('\n')) {
    const [sha, ...parents] = line.split(' ');
    for (const parent of parents) mark(parent, ranks.get(sha)!);
  }
  // The newest commit that added each note: one removed and added again counts from its return.
  const added = new Map<string, string>();
  for (const entry of (await git('log', '--topo-order', '--no-renames', '--diff-filter=A', '--name-only', '--format=%x00%H', commit, '--', `${NOTES}/`)).split('\0')) {
    const [sha, ...files] = entry.split('\n').filter(Boolean);
    for (const file of files) if (!added.has(file)) added.set(file, sha);
  }
  // Keep only note dates in the cache, not the whole commit graph.
  const dates = new Map<string, FixedIn>();
  for (const [file, sha] of added) if (notes.has(file)) {
    const rank = ranks.get(sha);
    dates.set(file, rank === undefined ? 'unreleased' : tips[rank].version);
  }
  return { newest: versions.at(-1)!, fixedIn: key => dates.get(`${NOTES}/${key}.json`) ?? null };
}

/**
 * The intake bridge's metadata table. The bridge fences the reporter's title, text and diagnostics with more backticks
 * than they contain, so a row written there is never read. The app claims the values, so each is still untrusted text.
 */
function reportedRows(description: string | null | undefined) {
  const rows = new Map<string, string>();
  let fence = '', table = false;
  for (const line of (description ?? '').split('\n')) {
    if (fence) { if (line === fence) fence = ''; continue; }
    if (/^`{3,}$/.test(line)) { fence = line; continue; }
    if (!table) { table = line === '| Field | Value |'; continue; }
    const row = /^\| ([^|]+) \| ([^|]*) \|$/.exec(line);
    if (!row) break;
    if (!rows.has(row[1])) rows.set(row[1], row[2]);
  }
  return rows;
}
/** The version and build a report's app named. */
export function reportedVersion(description: string | null | undefined): Version | null {
  const rows = reportedRows(description);
  const app = REPORTED_VERSION.exec(rows.get('App version') ?? ''), row = rows.get('Build') ?? '';
  if (!app) return null;
  const build = REPORTED_BUILD.test(row) ? row : app[2];
  return { version: app[1], ...build && { build } };
}

// A closed form for each, so no other text fits: a system version with its optional name, and a hardware identifier.
const REPORTED_OS = /^(?:(?:iOS|iPadOS|macOS|Android|Windows|Linux) )?\d{1,3}(?:\.\d{1,3}){0,3}$/, REPORTED_DEVICE = /^(?:(?:iPhone|iPad|iPod|Mac|MacBook|MacBookAir|MacBookPro|Macmini|MacPro|iMac)\d{1,2}[,_]\d{1,2}|arm64|x86_64)$/;
/** The system version and device model a report's app named, each only when it has that value's own form. */
export function reportedDevice(description: string | null | undefined): { os?: string; device?: string } {
  const rows = reportedRows(description), os = rows.get('OS version') ?? '', device = rows.get('Device model') ?? '';
  return { ...REPORTED_OS.test(os) && { os }, ...REPORTED_DEVICE.test(device) && { device } };
}

/** `match`: the same problem. `regression`: the reporter already had the fix. `check`: only the code can tell. `owner`: cancelled work. */
export type MatchKind = 'match' | 'regression' | 'check' | 'owner';
/** What a report's match to a ticket means. Every later step uses this result; no version or release question reaches the owner. */
export function classifyMatch(status: string, fixedIn: FixedIn, newest: string | null, reported: Version | null): MatchKind {
  if (status === 'cancelled') return 'owner';
  if (status !== 'done') return 'match';
  if (!fixedIn) return 'check';
  if (fixedIn === 'unreleased') return reported && newest && compare(reported.version, newest) > 0 ? 'check' : 'match';
  if (!reported) return 'match';
  const order = compare(fixedIn.version, reported.version);
  if (order) return order > 0 ? 'match' : 'regression';
  if (!fixedIn.build) return 'regression';
  return reported.build && compare(reported.build, fixedIn.build) >= 0 ? 'regression' : 'check';
}

// Concurrent reviews share only the fetched commit and its release facts, never a disposable snapshot.
const snapshotRevisions = sharedReads<string>(Infinity, 0);
// Publishing a tag or rebuild need not move the branch tip.
const releaseReads = sharedReads<Releases>(16, 60_000);
/** The fetched tip of the project's release branch. */
export const releaseHead = (project: Project) => snapshotRevisions(commitKey(project.repoPath, project.baseBranch), async () => {
  const branch = project.baseBranch;
  await exec('git', ['-C', project.repoPath, 'fetch', '--quiet', '--no-write-fetch-head', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeout: 120_000 });
  return (await exec('git', ['-C', project.repoPath, 'rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`])).stdout.trim();
});
/** The release facts at `commit`, or why they cannot be read now. A report then waits: no match is judged from tags alone. */
export async function projectReleases(project: Project, commit: string, options: TriageOptions): Promise<Releases | { unreadable: string }> {
  try {
    return await releaseReads(commitKey(project.repoPath, commit), () => readReleases(project.repoPath, commit, async () => {
      if (!options.releases) throw new Error('no GitHub connection');
      return options.releases(project.githubRepo);
    }));
  } catch (error) { return { unreadable: `releases cannot be read: ${safeError(error)}` }; }
}
/** The release facts that judge a match to `matched`; an unfinished ticket needs none. */
export const matchReleases = async (target: Inbox, matched: Ticket, options: TriageOptions) =>
  matched.status === 'done' ? projectReleases(target.project, await releaseHead(target.project), options) : NO_RELEASES;

/** A finished ticket that a report matched although its fix did not reach the reporter's build, or may not have. */
export type Original = { id: string; key: string; kind: 'regression' | 'check'; fixedIn: FixedIn; reported: Version | null };
export const originalOf = (ticket: Ticket, matched: Ticket, releases: Releases): Original | undefined => {
  const fixedIn = releases.fixedIn(matched.key), reported = reportedVersion(ticket.description), kind = classifyMatch(matched.status, fixedIn, releases.newest, reported);
  return kind === 'regression' || kind === 'check' ? { id: matched.id, key: matched.key!, kind, fixedIn, reported } : undefined;
};
export const releasedText = ({ fixedIn, reported }: Original) => `first released in ${fixedInText(fixedIn)}, reported from ${versionText(reported!)}`;
export const fixedInText = (fixedIn: FixedIn) => fixedIn && typeof fixedIn === 'object' ? versionText(fixedIn) : fixedIn;
