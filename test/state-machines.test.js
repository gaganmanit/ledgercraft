import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { defineMachine, IllegalTransitionError } from "../lib/state-machine.js";
import { AMENDMENT_LIFECYCLE, amendmentIsActive } from "../lib/gst-amendment-lifecycle.js";
import { ITC_ACTIONS, ITC_BUCKETS, ITC_FLOWS, isItcFlow, itcDestination, itcSourceBuckets } from "../lib/gst-itc-flows.js";
import { EDIT_LOG_VIEW } from "../lib/edit-log-view.js";

const door = () => defineMachine({ name: "door", initial: "closed", states: { closed: { open: "opened", lock: "locked" }, opened: { close: "closed" }, locked: {} } });

test("a machine answers legal moves and refuses every move outside its table", () => {
  const machine = door();
  assert.equal(machine.transition("closed", "open"), "opened");
  assert.equal(machine.transition("opened", "close"), "closed");
  assert.equal(machine.can("opened", "open"), false);
  assert.equal(machine.next("opened", "open"), null);
  assert.equal(machine.next("nowhere", "open"), null, "an undeclared state accepts nothing");
  assert.equal(machine.next("closed", "toString"), null, "inherited object keys are not events");
  assert.deepEqual(machine.eventsFrom("closed"), ["open", "lock"]);
  assert.deepEqual(machine.eventsFrom("missing"), []);
  assert.equal(machine.isTerminal("locked"), true);
  assert.equal(machine.isTerminal("closed"), false);
  assert.equal(machine.isTerminal("missing"), false);
  assert.deepEqual(machine.events, ["open", "lock", "close"]);
  assert.deepEqual(machine.transitions.map(row => `${row.from}-${row.event}->${row.to}`), ["closed-open->opened", "closed-lock->locked", "opened-close->closed"]);
  assert.throws(() => machine.transition("locked", "open"), error => error instanceof IllegalTransitionError && error.from === "locked" && error.event === "open" && /door: "open" is not allowed from "locked"/.test(error.message));
  assert.ok(Object.isFrozen(machine) && Object.isFrozen(machine.states) && Object.isFrozen(machine.states.closed) && Object.isFrozen(machine.transitions[0]));
});

test("a machine keeps a domain's refusal sentence and rejects tables with dangling states", () => {
  const fixed = defineMachine({ name: "m", initial: "a", states: { a: { go: "b" }, b: {} }, illegal: "Already gone" });
  assert.throws(() => fixed.transition("b", "go"), { name: "IllegalTransitionError", message: "Already gone" });
  const computed = defineMachine({ name: "m", initial: "a", states: { a: {} }, illegal: (from, event) => `${event} from ${from}` });
  assert.throws(() => computed.transition("a", "go"), { message: "go from a" });
  assert.throws(() => defineMachine({ name: "m", initial: "a", states: { a: { go: "b" } } }), /undeclared state/);
  assert.throws(() => defineMachine({ name: "m", initial: "z", states: { a: {} } }), /initial state "z"/);
  assert.throws(() => defineMachine({ name: "", initial: "a", states: { a: {} } }), /needs a name/);
});

test("an outward amendment is prepared once, then filed or withdrawn, and never moves again", () => {
  const m = AMENDMENT_LIFECYCLE;
  assert.equal(m.initial, "prepared");
  assert.equal(m.transition("prepared", "record-filing"), "filed");
  assert.equal(m.transition("prepared", "withdraw"), "withdrawn");
  assert.deepEqual([...m.events].sort(), ["record-filing", "withdraw"], "the event names are the saved event actions and route segments");
  for (const terminal of ["filed", "withdrawn"]) {
    assert.equal(m.isTerminal(terminal), true);
    for (const event of m.events) assert.throws(() => m.transition(terminal, event), /Only an active unfiled preparation can be withdrawn or marked filed/);
  }
  assert.throws(() => m.transition("prepared", "file"), /Only an active unfiled/);
  assert.equal(amendmentIsActive("prepared"), true);
  assert.equal(amendmentIsActive("filed"), true);
  assert.equal(amendmentIsActive("withdrawn"), false);
});

/* The rules exactly as gst-itc.js and gst-itc-ui.js wrote them before ITC_FLOWS; the table must match them. */
function previousSources(action, { correctIneligibility, reportExistingExpense }) {
  if (action === "claim" || action === "prior-claim") return ["unreviewed", "unclaimed", "temporary-hold", ...(correctIneligibility ? ["permanent"] : [])];
  if (action === "temporary") return ["claimable", "unreviewed", "unclaimed"];
  if (action === "permanent") return ["claimable", "unreviewed", "unclaimed", "temporary-hold", "temporary-reversed", "temporary-gross", ...(reportExistingExpense ? ["permanent"] : [])];
  if (action === "reclaim") return ["temporary-reversed", "temporary-gross"];
  if (action === "credit-note") return ITC_BUCKETS.filter(bucket => bucket !== "credited");
  return [];
}
function previousDestination(action, from, grossAndReversal) {
  if (action === "credit-note") return "credited";
  return action === "permanent" ? "permanent" : action === "temporary" ? (from === "claimable" ? "temporary-reversed" : grossAndReversal ? "temporary-gross" : "temporary-hold") : "claimable";
}

test("ITC flows offer the same sources, in the same order, and the same destinations as the rules they replace", () => {
  for (const action of [...ITC_ACTIONS, "unknown"]) for (const correctIneligibility of [false, true]) for (const reportExistingExpense of [false, true]) for (const grossAndReversal of [false, true]) {
    const conditions = { correctIneligibility, reportExistingExpense, grossAndReversal };
    const sources = itcSourceBuckets(action, conditions);
    assert.deepEqual(sources, previousSources(action, conditions), `${action} ${JSON.stringify(conditions)}`);
    for (const from of sources) assert.equal(itcDestination(action, from, conditions), previousDestination(action, from, grossAndReversal), `${action} from ${from}`);
  }
});

test("ITC flows refuse moves outside the table, and credited tax never moves again", () => {
  assert.equal(itcDestination("reclaim", "claimable"), null, "only reversed temporary credit can be reclaimed");
  assert.equal(itcDestination("claim", "permanent"), null, "a permanent cost is claimed only as a documented correction");
  assert.equal(itcDestination("claim", "permanent", { correctIneligibility: true }), "claimable");
  assert.equal(itcDestination("temporary", "temporary-hold"), null);
  assert.equal(isItcFlow("claim", "unreviewed", "claimable"), true);
  assert.equal(isItcFlow("claim", "unreviewed", "permanent"), false, "a claim cannot land in permanent cost");
  assert.equal(isItcFlow("temporary", "unclaimed", "temporary-gross"), true, "replay accepts a row whatever its condition");
  for (const action of ITC_ACTIONS) {
    assert.equal(itcSourceBuckets(action, { correctIneligibility: true, reportExistingExpense: true, grossAndReversal: true }).includes("credited"), false, `${action} never takes from credited`);
    for (const to of ITC_BUCKETS) assert.equal(isItcFlow(action, "credited", to), false);
  }
  for (const row of ITC_FLOWS) {
    assert.ok(ITC_ACTIONS.includes(row.action) && ITC_BUCKETS.includes(row.from) && ITC_BUCKETS.includes(row.to), JSON.stringify(row));
    assert.ok(Object.isFrozen(row));
  }
  assert.ok(Object.isFrozen(ITC_FLOWS) && Object.isFrozen(ITC_BUCKETS) && Object.isFrozen(ITC_ACTIONS));
});

test("the edit log view never asks for the next page while another read is on its way", () => {
  const m = EDIT_LOG_VIEW;
  assert.equal(m.initial, "loading");
  // First read, a page more, a filter change, a failure, a retry.
  let phase = m.initial;
  for (const [event, expected] of [["reload", "loading"], ["loaded", "ready"], ["more", "appending"], ["loaded", "ready"], ["reload", "loading"], ["failed", "failed"], ["reload", "loading"], ["loaded", "ready"]]) {
    phase = m.transition(phase, event);
    assert.equal(phase, expected, `${event}`);
  }
  assert.equal(m.transition("appending", "failed"), "ready", "a failed next page keeps the list it would have extended");
  assert.equal(m.transition("appending", "reload"), "loading", "a filter change supersedes a next page");
  for (const busy of ["loading", "appending", "failed"]) assert.equal(m.can(busy, "more"), false, `no next page while ${busy}`);
  assert.throws(() => m.transition("failed", "loaded"), IllegalTransitionError);
  assert.throws(() => m.transition("ready", "failed"), IllegalTransitionError);
  for (const state of Object.keys(m.states)) assert.equal(m.can(state, "reload"), true, `a filter change is always possible from ${state}`);
});

test("shared state tables load in the browser too: they import nothing but ./state-machine.js", async () => {
  for (const name of ["state-machine.js", "gst-amendment-lifecycle.js", "gst-itc-flows.js", "edit-log-view.js"]) {
    const source = await readFile(new URL(`../lib/${name}`, import.meta.url), "utf8");
    for (const [, specifier] of source.matchAll(/^\s*import\b[^;\n]*\bfrom\s+["']([^"']+)["']/gm)) assert.equal(specifier, "./state-machine.js", `${name} imports ${specifier}`);
  }
});
