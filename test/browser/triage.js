// Real Triage view, its settings and start path; synthetic state, toggle, config and dispatch endpoints only.
import { until, settle, openSearch, checkPageHead, checkTimesFollowClock } from "./search.js";
import { html, render } from '../../web/lib/h.js';
import '../../web/lib/theme.js';
import { applyState, actions, config, notice, operations, issues, sessionOverrides } from '../../web/lib/store.js';
import { confirmation, finishConfirmation } from '../../web/lib/confirmation.js';
import { Confirmation } from '../../web/ui/overlay.js';
import { Triage } from '../../web/views/Triage.js';
import { TriageSettings } from '../../web/views/Settings.js';
import { ReadyReports, reportTickets, InboxReports } from '../../web/components/Reports.js';
const root = document.querySelector('#root');
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const state = {
  config: { enabled: false, tracker: { kind: "kanvil", url: 'https://kanvil.example.test' }, triage: { enabled: true, promptFile: '/triage.md' }, models: [], projects: [{ enabled: true, trackerProjectId: 'p', name: 'Example', upstreams: [], scopes: ['app'], inbox: { trackerProjectId: 'pin', label: 'intake', maxPromotionsPerDay: 10 } }, { enabled: true, trackerProjectId: 'o', name: 'Other', upstreams: [], scopes: ['api'], inbox: { trackerProjectId: 'oin', label: 'report' } }] },
  status: { jobs: [], upNext: { tickets: [
    { id: 't43', key: 'EX-43', projectId: 'p', title: 'Adjust zoom on the current page', createdAt: ago(6), priority: 'low', difficulty: 'med', automationReady: true, labels: ['ux', 'med', 'app', 'from-user-report'] },
    { id: 't40', key: 'EX-40', projectId: 'p', labels: ['from-user-report', 'auto-promoted'], automationReady: true },
    { id: 't42', key: 'EX-42', projectId: 'p', labels: ['from-user-report'], automationReady: true },
    { id: 't44', key: 'EX-44', projectId: 'p', labels: ['ux', 'app'], automationReady: true },
  ] }, triageEnabled: true, triageStreams: [
    { project: 'Example', projectId: 'p', inboxId: 'pin', label: 'intake', synchronized: true, untriaged: 2, failed: 1, running: 'PIN-4', oldestUntriagedAt: ago(185), promoted: 3, queued: 1, blocked: 1, needsOwner: 1, limit: 10 },
    { project: 'Other', projectId: 'o', inboxId: 'oin', label: 'report', synchronized: true, untriaged: 0, failed: 0, running: null, oldestUntriagedAt: null, promoted: 0, queued: 0, blocked: 0, needsOwner: 0, limit: null },
  ], triageResults: [
    { id: 6, time: ago(1), kind: 'triage', text: 'PIN-7 promoted to EX-40', data: { ticket: 'PIN-7', ticketId: 't7', inboxId: 'pin', projectId: 'p', project: 'Example', outcome: 'promoted', promoted: 'EX-40', promotedId: 't40' },
      promotedTicket: { taskId: 't40', projectId: 'p', key: 'EX-40', title: 'Launch crash with empty saved state', status: 'todo', priority: 'high', difficulty: 'med', labels: ['bug', 'med', 'app', 'from-user-report', 'auto-promoted'], automationReady: true, unavailable: null, listed: true } },
    { id: 8, time: ago(12), kind: 'triage', text: 'PIN-8 promoted to EX-41', data: { ticket: 'PIN-8', ticketId: 't8', inboxId: 'pin', projectId: 'p', project: 'Example', outcome: 'promoted', promoted: 'EX-41', promotedId: 't41' },
      promotedTicket: { taskId: 't41', projectId: 'p', key: 'EX-41', title: 'Settings sheet forgets the chosen theme after relaunch', status: 'todo', priority: 'medium', difficulty: 'low', labels: ['ux', 'low', 'web', 'from-user-report', 'auto-promoted'], automationReady: true, unavailable: null, listed: true } },
    { id: 5, time: ago(2), kind: 'triage', text: 'PIN-6 needs the owner: sensitive: workType sec', data: { ticket: 'PIN-6', ticketId: 't6', inboxId: 'pin', project: 'Example', outcome: 'needs-owner', reason: 'sensitive: workType sec' } },
    { id: 4, time: ago(3), kind: 'triage', text: 'PIN-5 promotion queued: 2 promotions in the last 24 hours', data: { ticket: 'PIN-5', ticketId: 't5', inboxId: 'pin', project: 'Example', outcome: 'promotion-queued', reason: '2 promotions in the last 24 hours' } },
    { id: 3, time: ago(4), kind: 'triage', text: 'PIN-3 triaged: duplicate, duplicate of EX-12', data: { ticket: 'PIN-3', ticketId: 't3', inboxId: 'pin', project: 'Example', outcome: 'triaged', verdict: 'duplicate', duplicateOf: 'EX-12' } },
    { id: 10, time: ago(40), kind: 'triage', text: 'PIN-10 promoted to EX-42', data: { ticket: 'PIN-10', ticketId: 't10', inboxId: 'pin', projectId: 'p', project: 'Example', outcome: 'promoted', promoted: 'EX-42', promotedId: 't42' },
      promotedTicket: { taskId: 't42', projectId: 'p', key: 'EX-42', title: 'Already running', status: 'in_progress', priority: 'low', difficulty: 'low', labels: [], automationReady: true, unavailable: 'Ticket is in_progress; it must be in todo', listed: false } },
    { id: 9, time: ago(200), kind: 'triage', text: 'GONE-1 promoted to EX-38', data: { ticket: 'GONE-1', ticketId: 'g1', inboxId: 'gone', projectId: 'p', project: 'Example', outcome: 'promoted', promoted: 'EX-38', promotedId: 't38' } },
    { id: 1, time: ago(90), kind: 'triage', text: 'PIN-1 promoted to EX-39', data: { ticket: 'PIN-1', ticketId: 't1', inboxId: 'pin', project: 'Example', outcome: 'promoted', promoted: 'EX-39' } },
    { id: 11, time: ago(20), kind: 'triage', text: 'PIN-9 closed during triage', data: { ticket: 'PIN-9', ticketId: 't9', inboxId: 'pin', project: 'Example', outcome: 'closed', reason: 'closed during triage' } },
    { id: 2, time: ago(30), kind: 'triage', text: 'PIN-2 triage failed: Timed out twice', data: { ticket: 'PIN-2', ticketId: 't2', inboxId: 'pin', project: 'Example', outcome: 'triage-failed', reason: 'Timed out twice' } },
  ],
  // Every open report with its stage. PIN-12 was triaged long before the 30 results above.
  triageReports: [
    { id: 5, time: ago(2), kind: 'triage', text: 'PIN-6 needs the owner: sensitive: workType sec', data: { ticket: 'PIN-6', ticketId: 't6', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'owner', outcome: 'needs-owner', reason: 'sensitive: workType sec' } },
    { id: 0, time: ago(4400), kind: 'triage', text: 'PIN-12 triaged: needs-info', data: { ticket: 'PIN-12', ticketId: 't12', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'owner', outcome: 'triaged', verdict: 'needs-info' } },
    { id: 2, time: ago(30), kind: 'triage', text: 'PIN-2 triage failed: Timed out twice', data: { ticket: 'PIN-2', ticketId: 't2', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'owner', outcome: 'triage-failed', reason: 'Timed out twice' } },
    { id: 0, time: ago(185), kind: 'triage', text: 'PIN-13 waiting for triage', data: { ticket: 'PIN-13', ticketId: 't13', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'working', outcome: 'waiting' } },
    { id: 0, time: ago(5), kind: 'triage', text: 'PIN-4 triaging', data: { ticket: 'PIN-4', ticketId: 't4', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'working', outcome: 'triaging' } },
    { id: 4, time: ago(3), kind: 'triage', text: 'PIN-5 promotion queued: 2 promotions in the last 24 hours', data: { ticket: 'PIN-5', ticketId: 't5', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'working', outcome: 'promotion-queued', reason: '2 promotions in the last 24 hours' } },
  ] },
};
let posts = [], saves = [], dispatches = [], decisions = [], runs = 0;
window.fetch = async (url, init) => {
  // A start is refused, as a quota refusal answers, so it lands in the notification area.
  if (url === '/api/dispatch') {
    const input = JSON.parse(init.body), id = init.headers['Idempotency-Key']; dispatches.push(input);
    return Response.json({ id, input, state: 'done', result: { data: { reason: 'quota-exhausted' } } });
  }
  // The real endpoint answers with the config-save field error for an invalid limit.
  if (url === '/api/config') {
    const body = JSON.parse(init.body); saves.push(body);
    const limit = body.config.projects[0].inbox.maxPromotionsPerDay;
    if (limit !== null && (!Number.isInteger(limit) || limit < 0)) return Response.json({ message: 'projects.0.inbox.maxPromotionsPerDay: Too small: expected number to be >=0' }, { status: 400 });
    state.config = body.config;
    return Response.json(body.config);
  }
  if (url.startsWith('/api/triage/reports/')) { const body = JSON.parse(init.body); decisions.push(url.slice(20) + (body.override ? '+override' : '') + (body.reason ? `:${body.reason}` : '')); return Response.json({ state: 'written' }); }
  if (url === '/api/triage/run') { runs++; return Response.json({ queued: true }); }
  if (url.startsWith('/api/tickets/')) return Response.json({ message: 'Ticket not found' }, { status: 404 });
  if (url === '/api/triage/enabled') {
    const body = JSON.parse(init.body); posts.push(body);
    state.config.triage.enabled = body.enabled; state.status.triageEnabled = body.enabled;
    return Response.json({ ok: true });
  }
  return Response.json(state);
};
async function show() {
  render(null, root); posts = []; saves = []; dispatches = []; decisions = []; operations.value = [];
  state.config.projects[0].inbox.maxPromotionsPerDay = 10;
  state.config.triage.enabled = true; state.status.triageEnabled = true;
  applyState(state, true); render(html`<${Triage} />`, root); await settle();
}
// Promoted tickets waiting to start are the Queue page's Reports view.
async function showReady() { await show(); render(null, root); render(html`<${ReadyReports} />`, root); await settle(); }
// Reports waiting for triage or promotion are the Queue page's Inbox view.
async function showInbox() { await show(); render(null, root); render(html`<${InboxReports} />`, root); await settle(); }
// Section 0 is Inboxes; Needs you, In progress and History follow.
const section = (title) => [...root.querySelectorAll('section.section')].find((s) => s.querySelector('h2')?.textContent.startsWith(title));
const rows = (title) => [...((title ? section(title) : root)?.querySelectorAll('.next') ?? [])];
const keys = (title) => rows(title).map((r) => r.querySelector('.key').textContent).join();
const row = (key, title = key.startsWith('EX-') ? undefined : 'History') => rows(title).find((r) => r.querySelector('.key')?.textContent === key);
const button = (label) => [...root.querySelectorAll(`[aria-label="${label}"]`)].find((el) => el.getClientRects().length);
const visibleTag = (r) => [...r.querySelectorAll('.tag')].find((el) => el.getClientRects().length && /promoted|needs owner|needs-info|queued|duplicate|failed|closed|waiting|triaging/.test(el.textContent));
// Triage's settings live in the Settings area; the fixture mounts them under the view, in a settings page's section.
async function settings() {
  render(null, root);
  render(html`<${Triage} /><div class="page settings-page"><section class="section"><${TriageSettings} /></section></div>`, root);
  await settle();
  return root.querySelector('.settings-page');
}
async function run() {
  await show();
  const text = () => root.textContent;
  assert(/3 need you.*2 waiting, oldest 3 h \d+ min ago, triaging PIN-4, 1 queued, 3 promoted/.test(root.querySelector('.triage-inbox').textContent) && root.querySelectorAll('.triage-inbox')[1].textContent.includes('clear') && !root.querySelectorAll('.triage-inbox')[1].textContent.includes('need'), 'each inbox shows its queue in pipeline order and how many reports need the owner');
  await checkTimesFollowClock('Inbox triage', () => root.querySelector('.triage-inbox').textContent);
  assert(keys('Needs you') === 'PIN-6,PIN-2,PIN-12' && !keys('History').includes('PIN-12'), 'Needs you lists every open report waiting on the owner, including one older than the recent results');
  const info = row('PIN-12', 'Needs you');
  assert(visibleTag(info)?.textContent === 'needs-info' && info.textContent.includes('Needs more information') && info.textContent.includes('3d') && info.querySelector('a.next-ticket').href === 'https://kanvil.example.test/projects/pin/tickets/t12' && !info.querySelector('[aria-label^="Run "]'), 'a needs-info report says what it needs and how long it has waited, and opens its inbox ticket');
  assert(keys('In progress') === 'PIN-4,PIN-5,PIN-13' && visibleTag(row('PIN-13', 'In progress')).textContent === 'waiting' && !section('In progress').querySelector('.next-actions'), 'In progress lists the running report first, then the ones waiting on triage or promotion, with no actions');
  assert(['Needs you', 'In progress', 'History'].every((title, i, all) => !i || section(all[i - 1]).getBoundingClientRect().top < section(title).getBoundingClientRect().top), 'the lists follow a report from needing the owner to history');
  // A report opens in Factory's ticket panel, not the tracker.
  info.querySelector('a.next-ticket').click(); await settle();
  assert(new URLSearchParams(location.search).get('ticket') === 'PIN-12', `a report row opens the ticket panel: ${location.search}`);
  history.back(); await settle();
  // The owner's decisions: triage again where a second pass can change the result, and close after a confirmation.
  const labelled = (name) => root.querySelector(`[aria-label="${name}"]`);
  assert(button('Triage PIN-2 again') && labelled('Triage PIN-12 again') && labelled('Triage PIN-6 again') && labelled('Close PIN-6') && !labelled('Make a ticket of PIN-2'), 'a failed, needs-info or needs-owner report can be triaged again; a failed one cannot be made a ticket');
  // Making a ticket of a report triage would not promote is the first action, and asks first.
  assert(button('Make a ticket of PIN-12').textContent === 'Create ticket anyway' && button('Make a ticket of PIN-6').textContent === 'Approve', 'a needs-info or needs-owner report can be made a ticket');
  button('Make a ticket of PIN-12').click(); await settle();
  assert(!decisions.length && confirmation.value?.title === 'Make a ticket of PIN-12?' && confirmation.value.message.includes('Example'), 'making a ticket asks first and names the project');
  finishConfirmation(true); await settle();
  assert(decisions.join() === 't12/promote+override' && notice.value?.text === 'PIN-12 will become a ticket.', 'confirming posts the decision');
  decisions = [];
  // The page's one override decides whether a decision runs past the reserve; the start provider is not a triage choice.
  const override = root.querySelector('.page-head [aria-label="Override limits"]');
  assert(override.querySelectorAll('button').length === 1 && button('Override quota reserve').getAttribute('aria-pressed') === 'true' && !root.querySelector('[aria-label="Start provider"]'), 'the Sources page offers the quota reserve override alone');
  button('Override quota reserve').click(); await settle();
  assert(sessionOverrides.value.includes('idle') && !sessionOverrides.value.includes('reserve'), 'turning it off keeps the other start overrides');
  button('Triage PIN-2 again').click(); await settle();
  assert(decisions.join() === 't2/retry' && notice.value?.text === 'PIN-2 will be triaged again.', 'Triage again asks the scheduler to clear the result');
  labelled('Triage PIN-6 again').click(); await settle();
  assert(decisions.join() === 't2/retry,t6/retry' && notice.value?.text === 'PIN-6 will be triaged again.', 'a report that needs the owner can be triaged again without a confirmation');
  labelled('Close PIN-6').click(); await settle();
  assert(decisions.length === 2 && confirmation.value?.title === 'Close PIN-6?', 'closing a report asks first');
  finishConfirmation(true); await settle();
  assert(decisions.join() === 't2/retry,t6/retry,t6/close' && notice.value?.text === 'PIN-6 closed.', 'confirming closes the report');
  button('Override quota reserve').click(); await settle();
  labelled('Triage PIN-12 again').click(); await settle();
  assert(decisions.at(-1) === 't12/retry+override', 'with the override selected, Triage again runs past the reserve');
  assert(keys('History') === 'PIN-7,PIN-6,PIN-5,PIN-3,PIN-8,PIN-9,PIN-2,PIN-10,PIN-1,GONE-1', 'History lists every recent result as its report, newest first');
  assert(!root.textContent.includes('Ready to start') && !root.querySelector('[aria-label^="Run "]') && row('PIN-10').textContent.includes('Promoted to EX-42'), 'promoted tickets are started from the Queue; Triage keeps their results in History');
  assert(row('PIN-7').querySelector('a.tag')?.href === 'https://kanvil.example.test/projects/p/tickets/t40' && !row('PIN-7').querySelector('[aria-label^="Run "]'), 'a promoted result in History links its ticket and has no Start');
  assert(row('PIN-6').textContent.includes('Needs the owner: sensitive: workType sec') && !button('Run PIN-6 now'), 'other results show their outcome and cannot start');
  assert(visibleTag(row('PIN-9'))?.textContent === 'closed' && visibleTag(row('PIN-9')).classList.contains('tag-label') && row('PIN-9').textContent.includes('Closed during triage'), 'a report closed during triage shows a neutral closed tag, not an error');
  assert(row('PIN-3').querySelector('a.next-ticket').href === 'https://kanvil.example.test/projects/pin/tickets/t3', 'a report row links to its inbox ticket');
  // The ticket a duplicate result names opens from its own link, not the report the row opens.
  [...row('PIN-3').querySelectorAll('a')].find((a) => a.textContent === 'Open EX-12').click(); await settle();
  assert(new URLSearchParams(location.search).get('ticket') === 'EX-12', `a duplicate's link opens the named ticket, not the report: ${location.search}`);
  history.back(); await settle();
  assert(row('PIN-1').querySelector('a.tag')?.href === 'https://kanvil.example.test/projects/p/tickets/EX-39', 'a promoted result without its ticket links the tag by key');
  assert(row('GONE-1').querySelector('a.tag')?.href === 'https://kanvil.example.test/projects/p/tickets/t38', 'a result from an inbox no longer configured keeps its recorded project');
  // Search and order.
  const search = await openSearch();
  search.value = 'ex-41'; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(keys('Needs you') === '' && keys('History') === 'PIN-8', 'search narrows every list');
  search.value = 'sensitive'; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(keys('Needs you') === 'PIN-6' && keys('History') === 'PIN-6', 'search matches a report row by its outcome');
  root.querySelector('[role="radiogroup"][aria-label="Result order"] [aria-label="Oldest first"]').click(); await settle();
  search.value = 'pin-'; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(keys('History') === 'PIN-1,PIN-10,PIN-2,PIN-9,PIN-8,PIN-3,PIN-5,PIN-6,PIN-7', 'oldest first reverses the results');
  root.querySelector('[role="radiogroup"][aria-label="Result order"] [aria-label="Newest first"]').click(); await settle();
  search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  // The cog holds the triage switch.
  assert(button('Triage settings').getAttribute('href') === '/settings/sources', 'the cog leads to the Settings area');
  const toggle = root.querySelector('.page-head input[role="switch"][aria-label="Inbox triage"]');
  assert(toggle && toggle.checked, 'the triage switch sits with the view\'s controls');
  toggle.click(); await settle();
  assert(posts.length === 1 && posts[0].enabled === false, 'the switch posts triage.enabled = false');
  assert(text().includes('Triage is paused'), 'the page warns that triage is paused');
  // Layout: promoted rows are no taller than two lines plus Start, and nothing overflows.
  assert(document.documentElement.scrollWidth <= innerWidth, 'page stays within viewport');
  for (const r of rows()) assert(r.getBoundingClientRect().right <= innerWidth, `row ${r.querySelector('.key').textContent} stays within the viewport`);
  const left = (key) => visibleTag(row(key)).getBoundingClientRect().left;
  assert(['PIN-3', 'PIN-9', 'PIN-2', 'PIN-1'].every((key) => Math.abs(left(key) - left('PIN-6')) < 1), 'outcome tags line up at the start of the facet line');
  const queue = await ready();
  const toggles = posts.length, limits = await promotion();
  return { passed: true, viewport: [innerWidth, innerHeight], posts: toggles, ...queue, ...limits };
}
// The Queue page's Reports view: promoted tickets, their start path, search, filters and selection.
async function ready() {
  await showReady();
  assert(keys() === 'EX-40,EX-43,EX-41' && reportTickets().length === 3, 'Reports counts and lists ready user reports even without a promotion event, newest first and once each');
  const direct = row('EX-43');
  assert(direct.textContent.includes('Adjust zoom on the current page') && button('Run EX-43 now') && !direct.querySelector('[aria-label^="Open the report"]') && !direct.textContent.includes('promoted'), 'a labelled ticket can start without inventing a promotion or inbox link');
  await checkTimesFollowClock('Reports', () => row('EX-40').textContent);
  const ex40 = row('EX-40');
  assert(ex40.textContent.includes('Launch crash with empty saved state') && ex40.textContent.includes('from PIN-7') && ex40.querySelector('.meta-project').textContent === 'Example', 'a promoted row shows the new ticket and its report');
  assert(ex40.querySelector('a.next-ticket').href === 'https://kanvil.example.test/projects/p/tickets/t40', 'the row links to the promoted ticket');
  assert(visibleTag(ex40)?.textContent === 'promoted' && button('Run EX-40 now'), 'the promoted tag and Start show');
  assert(!root.querySelector('.next .tag-label') && ex40.textContent.includes('high') && ex40.textContent.includes('med'), 'promoted rows list priority and difficulty but not every label');
  assert(visibleTag(ex40).closest('.meta') && !visibleTag(ex40).closest('.next-actions'), 'the outcome tag sits on the facet line, beside Start rather than above it');
  // Start goes through the shared start path with the page's overrides; a refusal lands in the notification area.
  button('Run EX-40 now').click(); await settle();
  await until(() => operations.value.every(op => op.state === 'done')); await settle();
  assert(JSON.stringify(dispatches[0]) === JSON.stringify({ ticket: 'EX-40', model: 'auto', overrideLimits: sessionOverrides.value }), 'Start dispatches the promoted key with the start options');
  assert(issues.value.some((i) => i.source === 'Triage starts' && i.error.problems[0].title === "Couldn't start EX-40"), 'a refused start is reported as a Triage start');
  operations.value = []; await settle();
  const search = await openSearch();
  search.value = 'ex-41'; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(keys() === 'EX-41', 'search narrows the tickets');
  search.value = 'sensitive'; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(keys() === '' && root.textContent.includes('No tickets match.'), 'an empty ticket list says the search matched nothing');
  search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  root.querySelector('[aria-label^="Filter runs"]').click(); await settle();
  [...document.querySelectorAll('.popover[aria-label="Filters"] [role="group"][aria-label="Priority"] button')].find((b) => b.getAttribute('aria-label') === 'High').click(); await settle();
  assert(keys() === 'EX-40', 'filters narrow the tickets');
  [...document.querySelectorAll('.popover[aria-label="Filters"] button')].find((b) => b.getAttribute('aria-label') === 'Clear all filters').click(); await settle();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle();
  button('Select tickets').click(); await settle();
  assert(root.querySelectorAll('.next > .check').length === 3, 'all report tickets can be selected');
  button('Select visible report tickets').click(); await settle();
  button('Run selected tickets').click(); await settle();
  await until(() => operations.value.every(op => op.state === 'done')); await settle();
  assert(dispatches.slice(1).map((d) => d.ticket).sort().join() === 'EX-40,EX-41,EX-43', 'Run selected starts each selected ticket');
  operations.value = []; button('Done selecting tickets').click(); await settle();
  assert(document.documentElement.scrollWidth <= innerWidth, 'the Reports view stays within the viewport');
  assert(Math.abs(visibleTag(row('EX-41')).getBoundingClientRect().left - visibleTag(row('EX-40')).getBoundingClientRect().left) < 1, 'outcome tags line up within the Reports view');
  for (const key of ['EX-40', 'EX-41']) {
    const [project, first, second] = [...row(key).querySelector('.meta').children].filter((el) => el.getClientRects().length);
    assert(project.matches('.meta-project') && first.matches('.row-key') && first.textContent === key && second === visibleTag(row(key)) && second.getBoundingClientRect().left >= first.getBoundingClientRect().right, `${key}'s outcome tag directly follows its project and ticket key`);
  }
  const result = { dispatches: dispatches.length };
  await show();
  return result;
}
// Each inbox row shows its promotion counts and limit, and edits the limit through the settings save.
async function promotion() {
  await show();
  const text = () => root.textContent, lines = () => [...root.querySelectorAll('.triage-inbox')];
  assert(/1 queued, 3 promoted/.test(lines()[0].textContent), 'the first inbox shows its promotion counts');
  assert(lines()[0].textContent.includes('10 per day') && lines()[1].textContent.includes('Unlimited'), 'each inbox shows its limit next to its status');
  await settings();
  const rows = () => [...root.querySelectorAll('.settings-page .triage-inbox-settings')];
  assert(text().includes('Promoted to EX-39') && text().includes('needs owner') && text().includes('sensitive: workType sec') && text().includes('queued'), 'promotion outcomes are listed');
  // The shared limit picker: Paused, 5, 10, 20, 40, Other for any number, and Unlimited.
  const group = (row) => rows()[row].querySelector('[role="radiogroup"]');
  const one = (row) => new Set([...group(row).children].map((el) => Math.round(el.getBoundingClientRect().top))).size === 1;
  assert(one(0) && one(1), 'both promotion pickers initially fit one line, including at 382px');
  // A row too narrow for its choices scrolls sideways; each choice keeps a 44px target on touch screens.
  const coarse = matchMedia('(pointer: coarse)').matches;
  const reachable = (row) => [...group(row).children].every((el) => {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const r = el.getBoundingClientRect(), g = group(row).getBoundingClientRect();
    return Math.round(r.left) >= Math.round(g.left) && Math.round(r.right) <= Math.round(g.right) && (!coarse || (r.width >= 44 && r.height >= 44));
  });
  assert(reachable(0) && reachable(1), 'every choice scrolls into view and keeps a 44px touch target with touch input');
  const choice = (row, name) => [...group(row).querySelectorAll('button')].find((b) => b.textContent === name || b.getAttribute('aria-label') === name);
  const checked = (row) => group(row).querySelector('[aria-checked="true"]')?.textContent;
  const state = (row) => lines()[row].textContent;
  assert(group(0).getAttribute('aria-label') === 'Example promotions per day' && checked(0) === '10' && group(1).querySelector('[aria-checked="true"]')?.getAttribute('aria-label') === 'Unlimited', 'each inbox shows its saved limit in the picker');
  assert([...group(1).querySelectorAll('button')].map((b) => b.textContent).join(' ') === 'Paused 5 10 20 40 Other ∞', 'the quick picks');
  assert(!rows()[0].querySelector('input'), 'no bare number box');
  choice(0, 'Paused').click(); await settle();
  assert(config.value.projects[0].inbox.maxPromotionsPerDay === 0 && state(0).includes('Paused') && checked(0) === 'Paused', 'Paused stores 0');
  choice(0, 'Unlimited').click(); await settle();
  assert(config.value.projects[0].inbox.maxPromotionsPerDay === null && state(0).includes('Unlimited'), 'Unlimited stores null');
  choice(0, 'Another number per day').click(); await settle();
  const box = group(0).querySelector('input.slot-custom'), enter = () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  box.value = '-1'; box.dispatchEvent(new Event('input', { bubbles: true })); enter(); await settle();
  assert(config.value.projects[0].inbox.maxPromotionsPerDay === null && group(0).querySelector('input.slot-custom') && box.validationMessage, 'a negative limit is refused with the field error and the box stays open');
  box.value = '1.5'; box.dispatchEvent(new Event('input', { bubbles: true })); enter(); await settle();
  assert(config.value.projects[0].inbox.maxPromotionsPerDay === null && box.validationMessage, 'a fractional limit is refused with the field error');
  box.value = '12'; box.dispatchEvent(new Event('input', { bubbles: true })); enter(); await settle();
  assert(config.value.projects[0].inbox.maxPromotionsPerDay === 12 && checked(0) === '12' && state(0).includes('12 per day'), 'a custom limit is stored');
  choice(0, '20 per day').click(); await settle();
  assert([...group(0).querySelectorAll('.slot.open')].map((b) => b.textContent).join(' ') === '5 10 20', 'picks up to the limit light up');
  await actions.save(); await settle();
  assert(saves.length === 1 && saves[0].config.projects[0].inbox.maxPromotionsPerDay === 20 && saves[0].config.projects[1].inbox.maxPromotionsPerDay === undefined, 'saving writes only that inbox limit');
  assert(checked(0) === '20' && state(0).includes('20 per day'), 'the saved limit shows');
  assert(one(0) && one(1), 'each picker stays on one line');
  // The server still answers an invalid config with its field error.
  config.value = { ...config.value, projects: [{ ...config.value.projects[0], inbox: { ...config.value.projects[0].inbox, maxPromotionsPerDay: -1 } }, config.value.projects[1]] };
  await actions.save(); await settle();
  assert(saves.length === 2 && notice.value?.error && notice.value.text.startsWith('projects.0.inbox.maxPromotionsPerDay:'), 'the save path rejects an invalid limit with its field error');
  assert(document.documentElement.scrollWidth <= innerWidth, 'page stays within viewport');
  return { saves: saves.length, promotionPickersOnOneLine: true, viewport: [innerWidth, innerHeight] };
}
// Triage now: enabled only with waiting reports and no run in progress, beside the cog in the Inboxes header.
async function triageNow() {
  await show(); runs = 0;
  const now = () => button('Triage waiting reports now'), streams = state.status.triageStreams, saved = streams.map((s) => ({ ...s }));
  try {
    assert(now()?.disabled && now().dataset.tip === 'Triage is running', 'a running triage disables Triage now');
    streams[0].running = null; applyState(state, true); await settle();
    assert(!now().disabled, 'waiting reports enable Triage now');
    const head = section('Inboxes').querySelector('h2').getBoundingClientRect(), play = now().getBoundingClientRect(), cog = button('Triage settings').getBoundingClientRect();
    assert(Math.abs(play.top - cog.top) < 1 && play.right <= cog.left && cog.left - play.right < 16 && play.bottom > head.top && play.top < head.bottom && cog.right <= innerWidth, 'Triage now sits beside the cog on the Inboxes title line');
    now().click(); await settle();
    assert(runs === 1 && notice.value?.text === 'Triage started for waiting reports.', 'Triage now asks for one pass and confirms it');
    state.status.triageEnabled = false; state.config.triage.enabled = false; applyState(state, true); await settle();
    assert(!now().disabled, 'Triage now works while triage is paused');
    streams[0].untriaged = 0; applyState(state, true); await settle();
    assert(now().disabled && now().dataset.tip === 'No reports are waiting', 'no waiting reports disables Triage now');
    // A report triaged but not yet a ticket: Triage now covers it, and its row says what the last pass waited on.
    const reports = state.status.triageReports, row = (key) => [...section('In progress').querySelectorAll('.next')].find((el) => el.querySelector('.key')?.textContent === key);
    reports.push({ id: 0, time: ago(20), kind: 'triage', text: 'PIN-14 waiting for promotion', data: { ticket: 'PIN-14', ticketId: 't14', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'working', outcome: 'awaiting-promotion' } });
    state.status.triageDecision = { at: ago(1), results: [{ ticket: 'PIN-13', outcome: 'waiting', reason: 'report changed during triage' }, { ticket: 'PIN-14', outcome: 'waiting', reason: 'quota-budget', admission: true }] };
    try {
      applyState(state, true); await settle();
      assert(!now().disabled, 'a report waiting to be promoted enables Triage now');
      assert(row('PIN-14').textContent.includes('waiting for budget'), 'a waiting report names what stopped the last pass');
      assert(row('PIN-13').textContent.includes('report changed during triage') && !row('PIN-13').textContent.includes('waiting for budget'), "a report's own wait shows on that report alone");
      state.status.triageDecision.results.shift(); applyState(state, true); await settle();
      assert(row('PIN-13').textContent.includes('waiting for budget'), 'the reason that stopped the pass holds every other waiting report');
      assert(!row('PIN-5').textContent.includes('waiting for budget') && !section('Needs you').textContent.includes('waiting for budget'), 'only reports the next pass acts on carry it');
      assert(document.documentElement.scrollWidth <= innerWidth, 'page stays within viewport');
    } finally { reports.pop(); delete state.status.triageDecision; }
    assert(document.documentElement.scrollWidth <= innerWidth, 'page stays within viewport');
    return { runs, viewport: [innerWidth, innerHeight] };
  } finally { streams.splice(0, streams.length, ...saved); }
}
// The provider status and the provider recorded on the finished report update independently.
async function showProviders() {
  await show();
  state.status.triageDecision = {
    at: ago(1), results: [],
    providers: [{ provider: "claudeAgent", reason: "quota-budget" }, { provider: "codex", reason: "selected" },
      { provider: "antigravity", reason: "CLI persisted a conversation" }],
  };
  state.status.triageResults[0].data.provider = "codex";
  applyState(state, true); await settle();
}
async function providers() {
  await showProviders();
  const inboxes = section("Inboxes"), history = section("History");
  assert(inboxes.textContent.includes("Claude") && inboxes.textContent.includes("waiting for budget"), "Claude shows why it is waiting");
  assert(inboxes.textContent.includes("CLI persisted a conversation"), "sandbox refusal is visible");
  assert(history.textContent.includes("Codex"), "history names the provider that ran");
  assert(document.documentElement.scrollWidth <= innerWidth, "provider reasons stay within the viewport");
}
// The Queue's Inbox view: the reports triage or promotion will act on, running first then oldest, each with Run.
async function inbox() {
  await showInbox();
  assert(keys() === 'PIN-4,PIN-13,PIN-5' && !rows().some((r) => ['PIN-6', 'PIN-2', 'PIN-12'].includes(r.querySelector('.key').textContent)), `the Inbox view lists the pending reports, the running one first, then oldest: ${keys()}`);
  assert(['triaging', 'waiting', 'queued'].every((tag, i) => visibleTag(rows()[i])?.textContent === tag), 'each pending report shows its state');
  assert(button('Run PIN-4 now').disabled && !button('Run PIN-13 now').disabled && !button('Run PIN-5 now').disabled, 'a running report cannot be run again');
  // Run forces that report alone, past every triage limit, whatever the page's override chip says.
  button('Run PIN-13 now').click(); await settle();
  assert(decisions.join() === 't13/run' && notice.value?.text === 'PIN-13 started.', `Run asks the scheduler to run that report now: ${decisions}`);
  const search = await openSearch();
  search.value = 'pin-5'; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(keys() === 'PIN-5', 'search narrows the reports');
  search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
  assert(document.documentElement.scrollWidth <= innerWidth, 'the Inbox view stays within the viewport');
  for (const r of rows()) assert(r.getBoundingClientRect().right <= innerWidth, `row ${r.querySelector('.key').textContent} stays within the viewport`);
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
// With confirmed feedback a spam verdict waits for the owner, and a close tells followers the reason the owner picks.
// The reports stay in the fixture state until `restore` runs, since each decision reloads it.
const openReports = state.status.triageReports;
async function showFeedback() {
  state.status.triageReports = [
    { id: 0, time: ago(8), kind: 'triage', text: 'PIN-14 triaged: spam', data: { ticket: 'PIN-14', ticketId: 't14', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'owner', outcome: 'triaged', verdict: 'spam', feedback: true } },
    { ...openReports[1], data: { ...openReports[1].data, feedback: true } },
  ];
  await show();
  render(null, root); render(html`<${Triage} /><${Confirmation} />`, root); await settle();
}
const restore = () => { finishConfirmation(); state.status.triageReports = openReports; };
async function feedback() {
  try { return await feedbackChecks(); } finally { restore(); }
}
async function feedbackChecks() {
  await showFeedback();
  const spam = row('PIN-14', 'Needs you'), labelled = (name) => root.querySelector(`[aria-label="${name}"]`);
  assert(spam.textContent.includes('Looks like spam') && labelled('Confirm PIN-14 is spam') && labelled('PIN-14 is not spam: triage it again') && !labelled('Make a ticket of PIN-14') && !labelled('Triage PIN-14 again'), 'a spam verdict offers Confirm spam and Not spam');
  labelled('PIN-14 is not spam: triage it again').click(); await settle();
  assert(decisions.join() === 't14/retry+override', `Not spam sends the report through triage again: ${decisions}`);
  labelled('Confirm PIN-14 is spam').click(); await settle();
  assert(confirmation.value?.title === 'Close PIN-14 as spam?' && !confirmation.value.choices && confirmation.value.message.includes('anyone following it is told'), 'Confirm spam asks first and says followers hear about it');
  finishConfirmation(true); await settle();
  assert(decisions.join() === 't14/retry+override,t14/close:no_action', `Confirm spam closes the report: ${decisions}`);
  labelled('Close PIN-12').click(); await settle();
  const dialog = document.querySelector('dialog[open]'), submit = [...dialog.querySelectorAll('.dialog-actions button')].at(-1);
  const reasons = [...dialog.querySelectorAll('[role="radiogroup"] [role="radio"]')].map((b) => b.textContent);
  assert(reasons.join() === "Can't reproduce,Out of scope,Won't change" && submit.disabled, `a close asks for its reason before it can go: ${reasons}`);
  finishConfirmation(true); await settle();
  assert(confirmation.value && decisions.length === 2, 'a close without a reason does not post');
  dialog.querySelectorAll('[role="radio"]')[1].click(); await settle();
  assert(!submit.disabled && dialog.querySelectorAll('[role="radio"]')[1].getAttribute('aria-checked') === 'true', 'choosing a reason enables the close');
  assert(document.documentElement.scrollWidth <= innerWidth && dialog.getBoundingClientRect().right <= innerWidth, 'the dialog stays within the viewport');
  submit.click(); await settle();
  assert(decisions.at(-1) === 't12/close:out_of_scope' && notice.value?.text === 'PIN-12 closed.', `the chosen reason is posted: ${decisions}`);
  return { passed: true, viewport: [innerWidth, innerHeight] };
}
// What a report's match leads to: one waits for the report it matches, and one the owner must decide says why.
const wait = { id: 0, time: ago(50), kind: 'triage', text: 'PIN-16 waiting for PIN-12', data: { ticket: 'PIN-16', ticketId: 't16', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'working', outcome: 'waiting', waitsOn: 'PIN-12', feedback: true } };
// A report matched to a ticket: Forge still checks it, or left it to the owner with a reason.
const match = (n, duplicateOf, fields) => ({ id: 0, time: ago(3), kind: 'triage', text: `PIN-${n} triaged: duplicate, duplicate of ${duplicateOf}`, data: { ticket: `PIN-${n}`, ticketId: `t${n}`, inboxId: 'pin', projectId: 'p', project: 'Example', outcome: 'triaged', verdict: 'duplicate', duplicateOf, confirmation: { targetId: 't12x', version: 3 }, feedback: true, ...fields } });
async function showMatches(view = Triage) {
  state.status.triageReports = [
    { id: 0, time: ago(9), kind: 'triage', text: 'PIN-15 needs the owner: EX-12 covers this problem and was cancelled', data: { ticket: 'PIN-15', ticketId: 't15', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'owner', outcome: 'needs-owner', feedback: true } },
    { id: 0, time: ago(20), kind: 'triage', text: 'PIN-17 needs the owner: the code shows no defect, but EX-11 was first released in 1.9.0, reported from 1.9.1', data: { ticket: 'PIN-17', ticketId: 't17', inboxId: 'pin', projectId: 'p', project: 'Example', stage: 'owner', outcome: 'needs-owner', feedback: true } },
    openReports[1], wait, openReports[3], match(28, 'EX-41', { stage: 'working', checking: true }),
    match(27, 'EX-12', { stage: 'owner', unconfirmed: 'The ticket is about video playback, while the report describes a page that never loads after sign-in' }),
  ];
  // EX-12 has enough reports to wrap on a phone; EX-41 has the one it was made from and one match.
  state.status.triageMatches = [
    { ticketId: 't12x', projectId: 'p', inboxId: 'pin', project: 'Example', key: 'EX-12', title: 'Pages go blank after the phone switches from Wi-Fi to mobile data while a video plays', status: 'in_progress', priority: 'high', at: ago(30), reports: [3, 18, 19, 20, 21, 22, 23, 24, 25].map((n) => ({ ticketId: `t${n}`, key: `PIN-${n}`, confirmedBy: n % 2 ? 'owner' : 'forge' })) },
    { ticketId: 't41', projectId: 'p', inboxId: 'pin', project: 'Example', key: 'EX-41', title: 'Settings sheet forgets the chosen theme after relaunch', status: 'done', priority: 'medium', at: ago(300), reports: [{ ticketId: 't8', key: 'PIN-8' }, { ticketId: 't26', key: 'PIN-26', confirmedBy: 'forge' }] },
  ];
  const results = state.status.triageResults;
  state.status.triageResults = [{ id: 26, time: ago(1), kind: 'triage', text: 'PIN-25 added to EX-12; left out reproUrl: shop.example.com domain-too-new', data: { ticket: 'PIN-25', ticketId: 't25', inboxId: 'pin', projectId: 'p', project: 'Example', outcome: 'matched', duplicateOf: 'EX-12', reason: 'reproUrl: shop.example.com domain-too-new' } },
    { id: 27, time: ago(2), kind: 'triage', text: 'PIN-26 confirmed by Forge as a duplicate of EX-41: Both lose the chosen theme after a relaunch', data: { ticket: 'PIN-26', ticketId: 't26', inboxId: 'pin', projectId: 'p', project: 'Example', outcome: 'confirmed', duplicateOf: 'EX-41' } }, ...results];
  const decision = state.status.triageDecision;
  state.status.triageDecision = { at: ago(1), results: [{ ticket: 'PIN-16', outcome: 'waiting', reason: 'waiting for PIN-12' }, { ticket: 'PIN-28', outcome: 'waiting', reason: 'the report or its ticket changed during the check' }, { ticket: 'PIN-13', outcome: 'waiting', reason: 'quota-budget', admission: true }] };
  try { await show(); } finally { state.status.triageDecision = decision; delete state.status.triageMatches; state.status.triageResults = results; }
  render(null, root); render(html`<${view} />`, root); await settle();
}
async function matches() {
  try {
    await showMatches();
    assert(row('PIN-15', 'Needs you').textContent.includes('Needs the owner: EX-12 covers this problem and was cancelled') && !root.querySelector('[aria-label^="Confirm PIN-15"]'), 'a match the owner decides names its reason and is not offered as a duplicate');
    const waiting = row('PIN-16', 'In progress'), said = waiting.textContent.match(/waiting for PIN-12/gi);
    assert(said?.length === 1 && [...waiting.querySelectorAll('a')].some((a) => a.textContent === 'Open PIN-12'), `a waiting report says once what it waits for and links it: ${waiting.textContent}`);
    assert(row('PIN-13', 'In progress').querySelector('.tone-attention'), 'a report held for allowance still says so');
    const checking = row('PIN-28', 'In progress');
    assert(/checking/.test(checking.textContent) && checking.textContent.includes('the report or its ticket changed during the check') && checking.querySelector('[aria-label="Close PIN-28"]'), `a match Forge is checking says why it waits and can still be decided: ${checking.textContent}`);
    assert(row('PIN-27', 'Needs you').textContent.includes('Duplicate of EX-12, not confirmed: The ticket is about video playback'), 'a match Forge left to the owner says why');
    const links = (key) => [...row(key, 'Matched tickets').querySelectorAll('.meta a')];
    assert(keys('Matched tickets') === 'EX-12,EX-41' && links('EX-12').map((a) => a.textContent).join() === 'PIN-3,PIN-18,PIN-19,PIN-20,PIN-21,PIN-22,PIN-23,PIN-24,PIN-25' && links('EX-41').map((a) => a.textContent).join() === 'PIN-8,PIN-26', `each matched ticket lists its reports: ${section('Matched tickets')?.textContent}`);
    for (const link of links('EX-12')) { const box = link.getBoundingClientRect(); assert(box.width && box.right <= innerWidth && box.bottom <= row('EX-12', 'Matched tickets').getBoundingClientRect().bottom, `${link.textContent} is shown inside its row`); }
    const reports = (key) => [...row(key, 'Matched tickets').querySelectorAll('.report-link')].map((el) => el.textContent);
    assert(reports('EX-41').join() === 'PIN-8,PIN-26 by Forge' && reports('EX-12')[0] === 'PIN-3 by you', `the page names who confirmed each match: ${reports('EX-41')}`);
    row('EX-41', 'Matched tickets').querySelector('[aria-label^="More actions"]').click(); await settle();
    const undo = [...document.querySelectorAll('.next-menu button')].filter((b) => b.getClientRects().length);
    assert(undo.length === 1 && undo[0].getAttribute('aria-label') === 'Undo PIN-26: not a duplicate', 'only a confirmed match can be taken back');
    const posted = [], realFetch = window.fetch;
    window.fetch = async (url, options) => { if (options?.method === 'POST') posted.push([String(url), JSON.parse(options.body)]); return realFetch(url, options); };
    try {
      undo[0].click(); await settle();
      assert(confirmation.value?.title === 'PIN-26 is not a duplicate of EX-41?' && !posted.length, 'taking a match back asks first');
      finishConfirmation(true); await settle();
    } finally { window.fetch = realFetch; }
    assert(posted[0]?.[0].endsWith('/api/triage/reports/t26/promote'), `the match is taken back: ${JSON.stringify(posted)}`);
    await showMatches();
    links('EX-12')[4].click(); await settle();
    assert(new URLSearchParams(location.search).get('ticket') === 'PIN-21', `a report link opens that report: ${location.search}`);
    history.back(); await settle();
    assert(row('PIN-25').textContent.includes('Added to EX-12; left out reproUrl: shop.example.com domain-too-new') && [...row('PIN-25').querySelectorAll('a')].some((a) => a.textContent === 'Open EX-12'), 'History says what a comment left out and links its ticket');
    const search = await openSearch();
    search.value = 'pin-26'; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
    assert(keys('Matched tickets') === 'EX-41', 'searching for a report finds the ticket it is matched to');
    search.value = ''; search.dispatchEvent(new Event('input', { bubbles: true })); await settle();
    assert(document.documentElement.scrollWidth <= innerWidth, 'the matches stay within the viewport');
    await showMatches(InboxReports);
    assert(button('Run PIN-16 now').disabled && !button('Run PIN-13 now').disabled, 'a report that waits for another one cannot be run');
    return { passed: true, viewport: [innerWidth, innerHeight] };
  } finally { state.status.triageReports = openReports; }
}
async function phoneHeader() { await showReady(); return checkPageHead(); }
async function paging() {
  await show();
  const reports = (event) => Array.from({ length: 61 }, (_, id) => ({ ...event, id, data: { ...event.data, ticket: `PIN-${id + 100}`, ticketId: `r${id}` } }));
  applyState({ ...state, status: { ...state.status, triageReports: reports(state.status.triageReports[0]), triageResults: reports(state.status.triageResults.at(-1)) } });
  await settle();
  assert(rows("Needs you").length === 60, `expected 60 owner reports, got ${rows("Needs you").length}`);
  const more = [...section("History").querySelectorAll("button")].find(el => el.textContent.trim() === "Show 1 more of 1");
  more.click(); await settle();
  assert(rows("History").length === 61 && rows("Needs you").length === 60, "history expands independently of open reports");
}
window.triageTests = { paging, phoneHeader, show, showReady, showInbox, inbox, run, ready, promotion, triageNow, showProviders, providers, showFeedback, feedback, showMatches, matches };
await show();
