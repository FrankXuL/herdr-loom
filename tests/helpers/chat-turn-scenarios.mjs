const prompt = (id, text) => ({
  id: `${id}-user`, kind: "user", source: "composer", text,
});

const abort = (id) => ({
  id: `${id}-assistant`, kind: "assistant", streaming: false, stopReason: "aborted", text: "partial before stop",
});

const final = (id) => ({
  id: `${id}-assistant`, kind: "assistant", streaming: false, stopReason: "settled", text: "finished quickly",
});

const error = (id) => ({
  id: `${id}-assistant-error`, kind: "assistant", streaming: false, stopReason: "error", text: "provider error",
});

export const CHAT_TURN_SCENARIOS = [
  {
    id: "aborted-idle",
    expectedStatus: "stopped",
    ackOrders: ["before"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text), { id: `${id}-stream`, kind: "assistant", streaming: true, text: "partial before stop" }] },
      { state: { phase: "idle" }, items: (id) => [abort(id)] },
      { state: { phase: "idle" } },
    ],
  },
  {
    id: "phase-exited",
    expectedStatus: "failed",
    ackOrders: ["before"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text)] },
      { state: { phase: "exited" } },
    ],
  },
  {
    id: "idle-dialog",
    expectedStatus: "completed",
    ackOrders: ["before", "after"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text)] },
      { state: { phase: "idle", dialog: { id: "approval", method: "permission" }, dialogsPending: 1 } },
      { state: { phase: "idle", dialog: null, dialogsPending: 0 }, items: (id) => [final(id)] },
    ],
  },
  {
    id: "fast-final",
    expectedStatus: "completed",
    ackOrders: ["before", "after"],
    events: [
      { state: { phase: "idle" }, items: (id, text) => [prompt(id, text), final(id)] },
    ],
  },
  {
    id: "pending-no-final",
    disposition: "pending",
    expectedStatus: "completed",
    expectedNoFinalReply: true,
    ackOrders: ["before"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text), { id: `${id}-tool`, kind: "tool", text: "tool complete" }] },
      { state: { phase: "idle" } },
    ],
  },
  {
    id: "prior-error-then-final",
    expectedStatus: "completed",
    ackOrders: ["before", "after"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text), error(id)] },
      { state: { phase: "working" }, items: (id) => [{ id: `${id}-tool`, kind: "tool", text: "recovery tool complete" }, final(id)] },
      { state: { phase: "idle" } },
    ],
  },
  {
    id: "prior-abort-then-final",
    expectedStatus: "completed",
    ackOrders: ["before", "after"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text), abort(id)] },
      { state: { phase: "working" }, items: (id) => [{ id: `${id}-tool`, kind: "tool", text: "recovery tool complete" }, final(id)] },
      { state: { phase: "idle" } },
    ],
  },
  {
    id: "prior-error-then-no-final",
    expectedStatus: "completed",
    expectedNoFinalReply: true,
    ackOrders: ["before", "after"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text), error(id)] },
      { state: { phase: "working" }, items: (id) => [{ id: `${id}-tool`, kind: "tool", text: "recovery tool complete" }] },
      { state: { phase: "idle" } },
    ],
  },
  {
    id: "prior-abort-then-no-final",
    expectedStatus: "completed",
    expectedNoFinalReply: true,
    ackOrders: ["before", "after"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text), abort(id)] },
      { state: { phase: "working" }, items: (id) => [{ id: `${id}-tool`, kind: "tool", text: "recovery tool complete" }] },
      { state: { phase: "idle" } },
    ],
  },
  {
    id: "final-error",
    expectedStatus: "failed",
    ackOrders: ["before", "after"],
    events: [
      { state: { phase: "working" }, items: (id, text) => [prompt(id, text)] },
      { state: { phase: "idle" }, items: (id) => [error(id)] },
    ],
  },
];

export function scenarioUpserts(event, id, index, text = `prompt ${id}`) {
  return event.items?.(`${id}-${index}`, text) ?? [];
}
