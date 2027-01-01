/*
 * Where purchase ITC can move. Served to the browser as /gst-itc-flows.js, so the review form
 * offers exactly the source dispositions the server accepts.
 *
 * Every invoice line holds its tax, per tax head, in exactly one of ITC_BUCKETS at a time. An ITC
 * review (one of ITC_ACTIONS) moves amounts between buckets; each row of ITC_FLOWS is one legal
 * move. A row with `when` applies only while that condition holds, one with `unless` only while it
 * does not:
 *   correctIneligibility   the review corrects an earlier permanent ineligibility (evidence)
 *   reportExistingExpense  tax already in permanent cost is reviewed again (or the invoice is ineligible)
 *   grossAndReversal       the review reports gross Table 4(A)(5) ITC with a matching reversal
 * Rows are in the order sources are offered and allocated, which fixes the order of saved transfers.
 * `credited` is terminal: a linked supplier credit note takes tax out of the invoice for good.
 */

export const ITC_BUCKETS = Object.freeze(['unreviewed', 'unclaimed', 'claimable', 'permanent', 'temporary-hold', 'temporary-reversed', 'temporary-gross', 'credited']);
export const ITC_ACTIONS = Object.freeze(['claim', 'permanent', 'temporary', 'reclaim', 'prior-claim', 'credit-note']);

const claimRows = action => [
  { action, from: 'unreviewed', to: 'claimable' },
  { action, from: 'unclaimed', to: 'claimable' },
  { action, from: 'temporary-hold', to: 'claimable' },
  { action, from: 'permanent', to: 'claimable', when: 'correctIneligibility' },
];

export const ITC_FLOWS = Object.freeze([
  ...claimRows('claim'),
  ...claimRows('prior-claim'),
  { action: 'temporary', from: 'claimable', to: 'temporary-reversed' },
  { action: 'temporary', from: 'unreviewed', to: 'temporary-gross', when: 'grossAndReversal' },
  { action: 'temporary', from: 'unreviewed', to: 'temporary-hold', unless: 'grossAndReversal' },
  { action: 'temporary', from: 'unclaimed', to: 'temporary-gross', when: 'grossAndReversal' },
  { action: 'temporary', from: 'unclaimed', to: 'temporary-hold', unless: 'grossAndReversal' },
  ...['claimable', 'unreviewed', 'unclaimed', 'temporary-hold', 'temporary-reversed', 'temporary-gross'].map(from => ({ action: 'permanent', from, to: 'permanent' })),
  { action: 'permanent', from: 'permanent', to: 'permanent', when: 'reportExistingExpense' },
  { action: 'reclaim', from: 'temporary-reversed', to: 'claimable' },
  { action: 'reclaim', from: 'temporary-gross', to: 'claimable' },
  ...ITC_BUCKETS.filter(bucket => bucket !== 'credited').map(from => ({ action: 'credit-note', from, to: 'credited' })),
].map(row => Object.freeze(row)));

const applies = (row, conditions) => (!row.when || conditions[row.when] === true) && (!row.unless || conditions[row.unless] !== true);

/** The buckets `action` may take tax from under `conditions`, in allocation order. [] for an unknown action. */
export function itcSourceBuckets(action, conditions = {}) {
  const sources = [];
  for (const row of ITC_FLOWS) if (row.action === action && applies(row, conditions) && !sources.includes(row.from)) sources.push(row.from);
  return sources;
}

/** The bucket `action` moves tax from `from` into under `conditions`, or null when that move is not allowed. */
export function itcDestination(action, from, conditions = {}) {
  return ITC_FLOWS.find(row => row.action === action && row.from === from && applies(row, conditions))?.to ?? null;
}

/** True when some row moves `action` tax from `from` to `to`, whatever the conditions (for replaying saved reviews). */
export function isItcFlow(action, from, to) {
  return ITC_FLOWS.some(row => row.action === action && row.from === from && row.to === to);
}
