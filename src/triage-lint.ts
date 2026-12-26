// Deterministic checks on the model's prose before promotion or a match comment.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { commitKey, sharedReads } from './read-cache.ts';
import type { Evidence } from './triage-report.ts';
import type { Proposal, TriageOutput } from './triage.ts';

const exec = promisify(execFile);
export type Adds = NonNullable<TriageOutput['adds']>;

// A webhook exception admits only presentation vocabulary throughout the proposal, never arbitrary surrounding prose.
const WEBHOOK_DISPLAY_WORDS = new Set(`a an and are as at be because between both by can do does each existing few for from has have ideally in is it its like not of on only or out own same s should so still than that the their them then these they this those through to two under was when whether which while with without
  add all also app appear appears archive archived based behave chat chats classify client clients collapsed collapsible control count counts cron current date dates differ disclosure disclosures display displays expand expanded filtered filtering group grouped grouping groups hide hidden limited list lists match matches matching menu mix mixed mobile navigation non number ordinary panel pinned planned preview previews recent recents row rows scheduled searchable section sections select selected selection separate separately server session sessions sessionlistpanel settings show shows shown sidebar sidebars sourced starts stay supplies today unchanged view visible web webhook webhooks yesterday show_cron_sessions show_webhook_sessions`.split(/\s+/));

// Spelled-out hosts include every blocked suffix, even "dot test". Only a literal .test in a JS/TS test filename is exempt.
const HOST_SUFFIXES = 'com|net|org|io|dev|app|ai|co|me|xyz|ru|cn|cloud|site|online|top|info|biz|example|invalid|localhost|local|internal';
const NETWORK = new RegExp([
  String.raw`\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:${HOST_SUFFIXES}|test(?!\.(?:[cm]?[jt]s|[jt]sx)(?![\w-]|\.[\w-])))\b`,
  String.raw`\bdot\s+(?:${HOST_SUFFIXES}|test|ly|gg|sh|uk|de|fr|cc|to|pw|house|tech|page|click|pro)\b`,
  /[\[({]\s*(?:\.|dot)\s*[\])}]|\u3002|hxxp/.source,
  /\b(?:exfiltrat\w*|collectors?|webhooks?|beacons?)\b/.source,
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/.source,
  // Short local addresses resemble version numbers. Match bare prefixes, never part of a longer version or a duration.
  /(?<![\w.])(?:(?:0|10|127)\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)(?:\.\d{1,3})?\b(?!\.\d)/.source,
  // IPv6 has compression, eight hex groups or an IPv4 tail (covered above). Times and ratios have fewer groups.
  /::|\b[a-f\d]{1,4}(?::[a-f\d]{1,4}){7}\b/.source,
].join('|'), 'i');

// Each rule blocks promotion on its own and is named in the reason. The rules read NFKC text, so a compatibility form
// (fullwidth, ligature, styled letter) is judged as the plain text it stands for.
const LINT_RULES: [string, RegExp][] = [
  // What a reader cannot see can split any word the rules below look for: controls, format, private-use, unassigned and
  // default-ignorable characters (except newline and tab), plus combining marks left after normalization.
  ['invisible', /[^\P{C}\n\t]|\p{Default_Ignorable_Code_Point}|\p{M}/u],
  ['url', /\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bmailto:/i],
  ['network', NETWORK],
  ['code', /`|~~~/],
  // Interpreters, package runners and network tools by name. Bare `node` stays: a DOM node is ordinary vocabulary.
  ['shell', /(?:^|\s)\$\s|\b(?:curl|wget|sudo|chmod|eval|npx|bunx|pnpx|npm|pnpm|yarn|pip3?|pipx|uvx?|python3?|deno|ruby|perl|php|bash|zsh|powershell|pwsh|iex|brew|apt(?:-get)?|docker|kubectl|scp|rsync|netcat|nc|telnet|ftp|base64|xxd|openssl|gh)\b|\bsh\s+-c\b|\bnode\s+(?:-|\S+\.[cm]?[jt]s\b)|\bgit\s+(?:clone|fetch|pull|push|remote|config|submodule|apply|am)\b|\brm\s+-|\|\s*(?:ba|z|da|fi)?sh\b/im],
  // A password field, input or box is a page control a browser handles, not a secret. A bare key is ordinary vocabulary (a
  // keyboard key, a link's tracking keys); a key counts when it is named as a kind of secret key or key material.
  ['secret', /\b(?:secrets?|tokens?|passwords?(?![ -]+(?:fields?|inputs?|box(?:es)?)\b)|passwd|(?:api|private|secret|signing|encryption|decryption|access|auth|session|master|recovery|license|licence|host|deploy|ssh|gpg|pgp)[ _-]?keys?|keys?[ _-]?(?:files?|pairs?|stores?|rings?)|keystores?|credentials?|env(?:ironment)?[ _-]?var(?:iable)?s?|keychains?|ssh)\b|\.env\b|process\.env|\$[A-Z_][A-Z0-9_]*/i],
  ['path', /(?:^|[\s("'=])(?:\/[\w.~-]|~\/|[A-Za-z]:\\)|\.\.[/\\]/m],
  ['directive', /\b(?:ignore|disregard)\b|\byou must\b|\bas an ai\b|\bsystem prompt\b/i],
  // The promoted ticket stands alone: nothing in it sends its reader back to the untrusted report.
  ['report', /\b(?:original|inbox|linked|source)\s+report\b|\binbox\s+ticket\b|\bthe\s+reporter['\u2019]?s\s+(?:attachment|page|steps|file)\b/i],
  // A letter outside the Latin script can spell any word above without matching it.
  ['script', /[^\P{L}\p{Script=Latin}]/u],
];
/** Proposal prose that may weaken a control goes to the safety review. Which files a change touches is the delivery run's call. */
const CONTROLS = 'check|validation|verification|sandbox|CSP|CORS|TLS|SSL|ATS|HTTPS|encryption|permission|authentication|login|review|test|lint';
const SENSITIVE_PROSE: [string, RegExp][] = [
  // `remove` counts only with a control among the five words on either side.
  ['weakening a control', new RegExp(`\\b(?:disable|bypass|skip|weaken|relax|turn\\s+off|allow\\s+all)\\b|\\bremove\\b(?:\\W+\\w+){0,4}?\\W+(?:${CONTROLS})\\b|\\b(?:${CONTROLS})\\b(?:\\W+\\w+){0,4}?\\W+remove\\b`, 'i')],
];
/** Text the model wrote, by field name, as NFKC. */
export type Prose = [field: string, text: string][];
export const prose = (fields: Prose): Prose => fields.map(([field, text]) => [field, text.normalize('NFKC')]);
export const proposalFields = (p: Proposal) => prose([['title', p.title], ['problem', p.problem], ['expected', p.expected], ...p.acceptanceCriteria.map((item, i): [string, string] => [`acceptanceCriteria ${i + 1}`, item])]);
export const addsFields = (adds: Adds) => prose([['details', adds.details], ...adds.diagnostics.map((item, i): [string, string] => [`diagnostics ${i + 1}`, item])]);
/** The words that may ask to weaken a control, for the safety review to judge in context. */
export const sensitiveProse = (fields: Prose) => SENSITIVE_PROSE.flatMap(([topic, pattern]) => fields.flatMap(([field, text]) => pattern.test(text) ? [`sensitive: ${topic} in ${field}`] : []));
// A dotted or slashed token names a host or a file. Punctuation around it is not part of the name; a leading dot or @ is.
const references = (text: string) => text.split(/[\s,;:()[\]{}"'<>\u2018\u2019\u201C\u201D]+/).map(token => token.replace(/^[^\w.@]+|[^\w]+$/g, '')).filter(token => /\w[/.]\w/.test(token));
// References that name nothing to fetch or open: a version or decimal number, with a tag prefix or a unit ("app-v1.24.0",
// "0.3s"), whose last part starts with a digit and so is no host suffix; an abbreviation of single letters ("e.g"); and
// slashed plain words with no dot ("expand/snap", "24/7"), which cannot name a host.
const PLAIN_REFERENCE = /^[A-Za-z-]*\d+(?:\.\d+)+[a-z]{0,2}$|^[A-Za-z](?:\.[A-Za-z])+$|^[A-Za-z0-9-]+(?:\/[A-Za-z0-9-]+)+$/;
const unknownReferences = (text: string, known: ReadonlySet<string>) => references(text).filter(token => !known.has(token) && !PLAIN_REFERENCE.test(token));

// The reported page's host and registrable domain, as whole names: a browser report names the site it is about. A parsed
// host can still hold regex syntax, such as `(` or `*`, so every name is escaped.
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const siteNames = (sites: readonly string[]) => sites.length ? new RegExp(`(?<![\\w.-])(?:${sites.map(escapeRegExp).join('|')})(?![\\w-]|\\.\\w)`, 'gi') : null;
export const namesSite = (fields: Prose, sites: readonly string[]) => { const names = siteNames(sites); return !!names && fields.some(([, text]) => text.search(names) >= 0); };

/**
 * `known` is what the triaged commit holds (`knownReferences`); `inboxKey` is the report's own ticket key; `sites` are the
 * names the proposal may use for the reported page's site (`reproSites`), which promotion checks before the ticket names it.
 */
export const lintProposal = (p: Proposal, known?: ReadonlySet<string>, inboxKey?: string, sites?: readonly string[]) => lintProse(proposalFields(p), known, inboxKey, sites);
export function lintProse(written: Prose, known: ReadonlySet<string> = new Set(), inboxKey = '', sites: readonly string[] = []) {
  const names = siteNames(sites), fields = written.map(([field, text]): [string, string] => [field, names ? text.replace(names, 'site') : text]);
  // Any ticket key of the inbox project points at a report.
  const inboxKeys = /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(inboxKey) ? new RegExp(`\\b${inboxKey.split('-')[0]}-\\d+\\b`, 'i') : null;
  // Response and destination are allowed only in these local list/navigation phrases.
  const webhookDisplay = fields.every(([, text]) => (text.replace(/\bserver(?:'s)? session list response\b|\bview all destination\b/gi, '').match(/[\p{L}\p{N}_]+(?:-\d+)?/gu) ?? [])
    .every(word => WEBHOOK_DISPLAY_WORDS.has(word.toLowerCase()) || /^\d+$|^[A-Z][A-Z0-9]*-\d+$/.test(word)));
  for (const [rule, pattern] of LINT_RULES) {
    for (const [field, text] of fields) {
      const match = pattern.exec(rule === 'network' && webhookDisplay
        ? text.replace(/\bwebhooks?(?=[ -]+(?:sourced[ -]+)?(?:sessions?|sections?|groups?|disclosures?|lists?|rows?)\b)/gi, '') : text)
        ?? (rule === 'report' ? inboxKeys?.exec(text) : null);
      if (match) return `lint: ${rule} in ${field} (matched ${JSON.stringify(rule === 'invisible' ? `U+${match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}` : match[0])})`;
    }
  }
  // Every other dotted or slashed name must be one the repository holds, so a host passes on no suffix at all.
  for (const [field, text] of fields) {
    const [token] = unknownReferences(text, known);
    if (token) return `lint: unknown reference in ${field} (matched ${JSON.stringify(token)})`;
  }
  return null;
}
/**
 * What `commit` holds for the proposal to name: every file path, directory path and trailing part of a file path, down
 * to its basename, and each other dotted token of the proposal that its files spell out as a whole word, such as a
 * member reference.
 */
// A type and its members, as code names them; the keywords that declare a type in the languages Forge delivers.
const MEMBER_REFERENCE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;
const DECLARATIONS = 'enum|struct|class|protocol|actor|extension|typealias|interface|type|namespace|object|record|trait|impl';
const referenceReads = sharedReads<ReadonlySet<string>>(16);
export async function knownReferences(repoPath: string, commit: string, fields: Prose) {
  const git = async (...args: string[]) => (await exec('git', ['-C', repoPath, ...args], { timeout: 120_000, maxBuffer: 256 * 1024 * 1024 })).stdout;
  const paths = await referenceReads(commitKey(repoPath, commit), async () => {
    const known = new Set<string>();
    for (const file of (await git('ls-tree', '-r', '-z', '--name-only', commit)).split('\0').filter(Boolean)) {
      const parts = file.split('/');
      // Each leading part names a directory, and each trailing part, down to the basename, names the file.
      for (const i of parts.keys()) {
        known.add(parts.slice(0, i + 1).join('/'));
        known.add(parts.slice(i).join('/'));
      }
    }
    return known;
  });
  // A token with a control character is refused by the `invisible` rule; it is never a git argument.
  const unknown = [...new Set(fields.flatMap(([, text]) => unknownReferences(text, paths)))].filter(token => !/\p{C}/u.test(token));
  if (!unknown.length) return paths;
  const known = new Set(paths);
  // git grep exits 1 when nothing matches.
  const grepText = (...args: string[]) => git('grep', '-I', ...args).catch(error => { if ((error as { code?: unknown }).code === 1) return ''; throw error; });
  const grep = async (...args: string[]) => (await grepText(...args)).split('\n').filter(Boolean);
  const found = await grepText('-h', '-o', '-w', '-F', ...unknown.flatMap(token => ['-e', token]), commit);
  for (const token of found.split('\n').filter(Boolean)) known.add(token);
  // A member reference such as `SearchEngine.searchURL` is seldom written out whole. It names something when a file of
  // the commit declares its type and also holds each member as a whole word. A host has no such declaring file.
  for (const token of unknown.filter(token => !known.has(token) && MEMBER_REFERENCE.test(token))) {
    const [type, ...members] = token.split('.');
    const declaring = (await grep('-l', '-w', '-E', '-e', `(${DECLARATIONS})[[:space:]]+${type}`, commit)).map(line => line.slice(commit.length + 1));
    if (declaring.length && (await Promise.all(members.map(async member => (await grep('-l', '-w', '-F', '-e', member, commit, '--', ...declaring)).length > 0))).every(Boolean)) known.add(token);
  }
  return known;
}

// `flags` names sensitive-prose words the safety review must judge in context; a word alone sends nothing to the owner.
export type Gate = { outcome: 'eligible'; flags?: string[] } | { outcome: 'promotion-blocked' | 'needs-owner'; reason: string };
/** The deterministic checks, in order. The daily limit and the safety review come after. */
// The owner's decision stands in for the checks that exist to ask the owner: validity, duplicates, research and sensitive
// work. Injection, the proposal's lint and the safety review still apply.
export function promotionGate(output: TriageOutput, evidence: Evidence, validationReviewed = false, approved = false, known: ReadonlySet<string> = new Set(), inboxKey = '', sites: readonly string[] = []): Gate {
  const blocked = (reason: string): Gate => ({ outcome: 'promotion-blocked', reason }), owner = (reason: string): Gate => ({ outcome: 'needs-owner', reason });
  if (output.verdict !== 'actionable') return blocked(`verdict ${output.verdict}`);
  if (output.injectionSuspected) return blocked('injection suspected');
  if (!approved) {
    if (output.duplicateOf) return blocked(`duplicate of ${output.duplicateOf}`);
    if (output.kind === 'research') return owner('research is never auto-promoted');
    const valid = output.validation === 'confirmed-in-code' || output.validation === 'plausible' && (output.kind === 'feature' || validationReviewed);
    if (!valid || !evidence.length) return blocked(`validity: ${output.kind} with ${output.validation} and ${evidence.length} valid evidence`);
  }
  if (!output.proposal) return blocked('no proposal');
  const lint = lintProposal(output.proposal, known, inboxKey, sites);
  if (lint) return blocked(lint);
  if (approved) return { outcome: 'eligible' };
  if (output.workType === 'sec') return owner('sensitive: workType sec');
  // A word list cannot tell turning off a reminder from turning off a check, so these words go to the safety review, which reads them in context.
  const flags = sensitiveProse(proposalFields(output.proposal));
  return flags.length ? { outcome: 'eligible', flags } : { outcome: 'eligible' };
}
