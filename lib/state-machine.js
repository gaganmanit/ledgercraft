/*
 * Explicit state machines, shared by the server and the browser (served as /state-machine.js).
 *
 * A machine is one frozen table: each state lists the events it accepts and the state each event
 * leads to. A state that accepts no events is terminal. Any move that is not in the table is
 * illegal, and transition() refuses it instead of quietly producing a state no rule or screen
 * expects. Read `machine.transitions` for the whole table as { from, event, to } rows.
 *
 *   const door = defineMachine({ name: "door", initial: "closed",
 *     states: { closed: { open: "opened" }, opened: { close: "closed" } } });
 *   door.transition("closed", "open");  // "opened"
 *   door.can("opened", "open");         // false
 *   door.transition("opened", "open");  // throws IllegalTransitionError
 *
 * The helper has no dependencies, so lib/ and public/ modules may both import it.
 */

/** Thrown by transition() for a move the table does not allow. `from` and `event` say which. */
export class IllegalTransitionError extends Error {
  constructor(machine, from, event, message) {
    super(message || `${machine}: "${event}" is not allowed from "${from}"`);
    this.name = "IllegalTransitionError";
    this.machine = machine;
    this.from = from;
    this.event = event;
  }
}

/**
 * Builds a frozen machine from `states` ({ [state]: { [event]: nextState } }).
 * `illegal` is an optional message (or (from, event) => message) for refused moves, so a domain can
 * keep the sentence its users already see.
 * @param {{ name: string, initial: string, states: Record<string, Record<string, string>>, illegal?: string | ((from: string, event: string) => string) }} spec
 */
export function defineMachine({ name, initial, states, illegal }) {
  if (typeof name !== "string" || !name) throw new TypeError("A state machine needs a name");
  if (!states || typeof states !== "object") throw new TypeError(`${name}: states must be an object`);
  const table = {};
  const transitions = [];
  const events = new Set();
  for (const [from, edges] of Object.entries(states)) {
    if (!edges || typeof edges !== "object" || Array.isArray(edges)) throw new TypeError(`${name}: state "${from}" must map events to states`);
    for (const [event, to] of Object.entries(edges)) {
      if (!Object.hasOwn(states, to)) throw new TypeError(`${name}: "${from}" --${event}--> "${to}" leads to an undeclared state`);
      transitions.push(Object.freeze({ from, event, to }));
      events.add(event);
    }
    table[from] = Object.freeze({ ...edges });
  }
  if (!Object.hasOwn(table, initial)) throw new TypeError(`${name}: initial state "${initial}" is not declared`);
  const isState = state => typeof state === "string" && Object.hasOwn(table, state);
  const next = (from, event) => isState(from) && typeof event === "string" && Object.hasOwn(table[from], event) ? table[from][event] : null;
  return Object.freeze({
    name,
    initial,
    /** The table itself: { [state]: { [event]: nextState } }. */
    states: Object.freeze(table),
    /** Every { from, event, to } row, in declaration order. */
    transitions: Object.freeze(transitions),
    /** Every event name that appears in the table. */
    events: Object.freeze([...events]),
    isState,
    /** True for a declared state that accepts no event. */
    isTerminal: state => isState(state) && Object.keys(table[state]).length === 0,
    /** The events `state` accepts, in declaration order; [] for terminal or unknown states. */
    eventsFrom: state => isState(state) ? Object.keys(table[state]) : [],
    can: (from, event) => next(from, event) !== null,
    /** The state `event` leads to from `from`, or null when that move is illegal. */
    next,
    /** The state `event` leads to from `from`; throws IllegalTransitionError when that move is illegal. */
    transition(from, event) {
      const to = next(from, event);
      if (to !== null) return to;
      throw new IllegalTransitionError(name, from, event, typeof illegal === "function" ? illegal(from, event) : illegal);
    },
  });
}
