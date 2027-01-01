import { defineMachine } from "./state-machine.js";

/*
 * Lifecycle of one saved outward reporting correction (company.gst.outwardAmendments).
 * Served to the browser as /gst-amendment-lifecycle.js, so the history screen offers exactly the
 * moves the server accepts.
 *
 *   prepared --record-filing--> filed       the correction was filed on the portal (GSTR-1 of its period)
 *   prepared --withdraw-------> withdrawn   the unfiled preparation is set aside; it stays in the history
 *
 * A record is saved as `prepared` (record.status) and never rewritten. Each disposition is an
 * appended event whose `action` is the event name here; the effective status is the result of
 * replaying those events in sequence. `filed` and `withdrawn` are terminal: a record takes at most
 * one disposition, so a second one is refused.
 */
export const AMENDMENT_LIFECYCLE = defineMachine({
  name: "outward amendment",
  initial: "prepared",
  states: {
    prepared: { "record-filing": "filed", withdraw: "withdrawn" },
    filed: {},
    withdrawn: {},
  },
  illegal: "Only an active unfiled preparation can be withdrawn or marked filed",
});

/** True while a correction still counts in returns and blocks a second correction of the same document. */
export const amendmentIsActive = status => status !== "withdrawn";
