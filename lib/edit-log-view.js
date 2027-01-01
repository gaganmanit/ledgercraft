import { defineMachine } from "./state-machine.js";

/*
 * What the edit log screen (public/audit-ui.js) is doing. Served to the browser as /edit-log-view.js.
 *
 *   loading    the first read, or a read for changed filters, is on its way
 *   ready      a page of entries (or the empty message) is on screen
 *   appending  "Show more entries" is fetching the next page for the same filters
 *   failed     the last read for the current filters failed; its error is shown
 *
 * Only `ready` accepts "more", so the next page is never asked for while a different filter's read is
 * still running (which would append the new filter's rows to the old list). A failed "Show more"
 * keeps the list it would have extended, so it returns to `ready`. Changing a filter always starts a
 * fresh read, from any state.
 */
export const EDIT_LOG_VIEW = defineMachine({
  name: "edit log view",
  initial: "loading",
  states: {
    loading: { loaded: "ready", failed: "failed", reload: "loading" },
    ready: { reload: "loading", more: "appending" },
    appending: { loaded: "ready", failed: "ready", reload: "loading" },
    failed: { reload: "loading" },
  },
});
