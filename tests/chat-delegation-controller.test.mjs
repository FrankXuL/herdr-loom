import assert from "node:assert/strict";
import test from "node:test";

import { DelegationController } from "../mods/chat/delegation.js";

test("providers lists the installed providers", async () => {
  const controller = new DelegationController({
    installedProviders: async () => ["claude", "codex"],
  });

  assert.deepEqual(await controller.providers(), ["claude", "codex"]);
});

test("dispatch creates numbered Delegation Runs and sends only their prompts and images", async () => {
  const started = [];
  const sent = [];
  let time = 100;
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    now: () => time++,
    startHost: async (session) => {
      started.push(session);
      return {
        send: async (payload) => sent.push(payload),
        stop: async () => {},
        close() {},
      };
    },
  });

  const first = await controller.dispatch({
    provider: "codex",
    text: "Review this patch",
    images: ["/tmp/patch.png"],
  });
  const second = await controller.dispatch({ provider: "codex", text: "Check the edge case", images: [] });
  const third = await controller.dispatch({ provider: "claude", text: "Explain the API", images: [] });

  assert.deepEqual([first.label, second.label, third.label], ["codex #1", "codex #2", "claude #1"]);
  assert.deepEqual([first.ts, second.ts, third.ts], [100, 101, 102]);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(sent.map(({ text, images, mode }) => ({ text, images, mode })), [
    { text: "Review this patch", images: ["/tmp/patch.png"], mode: "auto" },
    { text: "Check the edge case", images: [], mode: "auto" },
    { text: "Explain the API", images: [], mode: "auto" },
  ]);
  assert.deepEqual(started.map(({ provider, label }) => ({ provider, label })), [
    { provider: "codex", label: "codex #1" },
    { provider: "codex", label: "codex #2" },
    { provider: "claude", label: "claude #1" },
  ]);
  assert.deepEqual([first.sessionId, second.sessionId, third.sessionId], started.map(({ id }) => id),
    "each new Delegated Session gets its own warm host, and each Delegation Run names it");
  assert.deepEqual(controller.runs, [first, second, third]);
  assert.deepEqual(controller.runs.map(({ status }) => status), ["running", "running", "running"]);
});

test("Delegation Runs start independently and dispatch resolves after each prompt is accepted", async () => {
  const gates = { codex: deferred(), claude: deferred() };
  const acknowledgements = { codex: deferred(), claude: deferred() };
  const sendStarted = { codex: deferred(), claude: deferred() };
  const updates = {};
  const started = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: ({ provider, onUpdate }) => {
      started.push(provider);
      updates[provider] = onUpdate;
      return gates[provider].promise;
    },
  });

  const codexDispatch = controller.dispatch({ provider: "codex", text: "First", images: [] });
  const claudeDispatch = controller.dispatch({ provider: "claude", text: "Second", images: [] });
  assert.deepEqual(started, ["codex", "claude"]);
  assert.deepEqual(controller.runs.map(({ status }) => status), ["starting", "starting"]);

  gates.claude.resolve({
    send: () => { sendStarted.claude.resolve(); return acknowledgements.claude.promise; },
    stop: async () => {}, close() {},
  });
  await sendStarted.claude.promise;
  const claudeRun = controller.runs[1];
  assert.equal(claudeRun.status, "starting", "the Delegation Run stays starting until send is accepted");
  acknowledgements.claude.resolve();
  assert.strictEqual(await claudeDispatch, claudeRun);
  assert.equal(claudeRun.status, "running");
  assert.equal(controller.runs[0].status, "starting", "the other Delegation Run can still be starting");
  updates.claude({ status: "completed", result: "Second task done" });
  assert.equal(claudeRun.status, "completed", "turn completion arrives after dispatch resolves");

  gates.codex.resolve({
    send: () => { sendStarted.codex.resolve(); return acknowledgements.codex.promise; },
    stop: async () => {}, close() {},
  });
  await sendStarted.codex.promise;
  acknowledgements.codex.resolve();
  const codexRun = await codexDispatch;
  assert.equal(codexRun.status, "running");
  updates.codex({ status: "completed", result: "First task done" });
  assert.equal(codexRun.status, "completed", "dispatch acceptance and turn completion are separate events");
});

test("progress and final results update a Delegation Run, and terminal states ignore late events", async () => {
  let update;
  const changes = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { send: async () => {}, stop: async () => {}, close() {} };
    },
    onChange: (runs) => changes.push(runs.map(({ status }) => status)),
  });

  const run = await controller.dispatch({ provider: "codex", text: "Inspect", images: [] });
  update({ progress: { text: "Searching", tool: "rg" } });
  assert.deepEqual(run.progress, { text: "Searching", tool: "rg" });
  update({ status: "completed", progress: "Done", result: "Found the issue" });
  update({ status: "failed", error: "late error", result: "wrong result" });

  assert.equal(run.status, "completed");
  assert.equal(run.progress, "Done");
  assert.equal(run.result, "Found the issue");
  assert.equal(run.error, null);
  assert.deepEqual(changes, [["starting"], ["running"], ["running"], ["completed"]]);
});

test("live provider process items and event time stay in memory on their Delegation Run", async () => {
  let update;
  let accept;
  let sends = 0;
  const snapshots = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    persist: { save: (snapshot) => snapshots.push(snapshot) },
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        send: () => ++sends === 1 ? new Promise((resolve) => { accept = resolve; }) : Promise.resolve({ disposition: "started" }),
        stop: async () => {}, close() {},
      };
    },
  });

  const dispatch = controller.dispatch({ provider: "codex", text: "Inspect", images: [] });
  const run = controller.runs[0];
  const first = [{ id: "tool-1", kind: "tool", name: "read_file", status: "running", args: { path: "src/a.js" } }];
  const savesBeforeProcess = snapshots.length;
  update({ progress: "Waiting for previous turn…", processItems: first, lastEventAt: 5000 }, run.id);

  assert.equal(run.status, "starting", "a waiting progress pulse does not accept the new turn");
  assert.equal(run.progress, "Waiting for previous turn…");
  assert.deepEqual(run.processItems, first);
  assert.equal(run.lastEventAt, 5000);
  const repeatedTool = [{ ...first[0], output: "read 1 KB" }];
  update({ processItems: repeatedTool, lastEventAt: 5100 }, run.id);
  assert.deepEqual(run.processItems, repeatedTool, "a full same-name activity snapshot replaces the previous one");
  assert.equal(run.lastEventAt, 5100, "a repeated tool name still advances real event time");
  const clockBack = [{ id: "tool-1", kind: "tool", name: "read_file", status: "running", output: "clock moved back" }];
  update({ processItems: clockBack, lastEventAt: 5050 }, run.id);
  assert.deepEqual(run.processItems, clockBack, "a wall-clock rollback cannot block the latest host snapshot");
  assert.equal(run.lastEventAt, 5050);
  const sameTimestamp = [{ ...clockBack[0], output: "another update at the same millisecond" }];
  update({ processItems: sameTimestamp, lastEventAt: 5050 }, run.id);
  assert.deepEqual(run.processItems, sameTimestamp, "same-millisecond events still replace the snapshot");
  update({ processItems: [], lastEventAt: 5150 }, run.id);
  assert.deepEqual(run.processItems, [], "an empty full snapshot removes prior live activity");
  update({ processItems: repeatedTool, lastEventAt: 5200 }, run.id);
  assert.deepEqual(run.processItems, repeatedTool);
  assert.equal(snapshots.length, savesBeforeProcess, "process-only updates do not persist per host frame");

  await new Promise((resolve) => setImmediate(resolve));
  accept({ disposition: "started" });
  await dispatch;
  update({ status: "completed", result: "Done" }, run.id);
  assert.equal(run.status, "completed");
  assert.deepEqual(run.processItems, repeatedTool, "terminal state retains the last live process snapshot while warm");
  assert.equal(snapshots.at(-1).runs[0].processItems, undefined, "live process detail is not written into the sidecar");
  assert.equal(snapshots.at(-1).runs[0].lastEventAt, undefined, "event timing is not written into the sidecar");
  const next = await controller.dispatch({ sessionId: run.sessionId, text: "Next", images: [] });
  assert.deepEqual(next.processItems, [], "a follow-up starts with an independent process snapshot");
  assert.equal(next.lastEventAt, null);
  update({ processItems: [{ id: "late", kind: "tool", name: "late old run" }], lastEventAt: 5300 }, run.id);
  assert.deepEqual(next.processItems, [], "a terminal run's late process frame cannot bleed into the follow-up");
});

test("an error update without an explicit status fails the Delegation Run", async () => {
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { send: async () => {}, stop: async () => {}, close() {} };
    },
  });

  const run = await controller.dispatch({ provider: "codex", text: "Run", images: [] });
  update({ streamText: "last readable output" }, run.id);
  update({ error: "The child session ended" });
  update({ progress: "late update" });

  assert.equal(run.status, "failed");
  assert.equal(run.error, "The child session ended");
  assert.equal(run.result, "last readable output");
  assert.equal(run.progress, null);
});

test("stop aborts only its Delegation Run and preserves its terminal status against late updates", async () => {
  const hosts = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: async ({ id, onUpdate }) => {
      const host = {
        id,
        onUpdate,
        stopped: 0,
        async send() {},
        async stop() { this.stopped++; },
        close() {},
      };
      hosts.push(host);
      return host;
    },
  });

  const first = await controller.dispatch({ provider: "codex", text: "Keep working", images: [] });
  const second = await controller.dispatch({ provider: "claude", text: "Stop this one", images: [] });
  hosts[1].onUpdate({ streamText: "last readable output" }, second.id);
  await controller.stop(second.id);

  assert.equal(first.status, "running");
  assert.equal(second.status, "stopped");
  assert.equal(second.result, "last readable output");
  assert.deepEqual(hosts.map(({ stopped }) => stopped), [0, 1]);
  hosts[1].onUpdate({ status: "completed", result: "late completion" });
  await controller.stop(second.id);
  assert.equal(second.status, "stopped");
  assert.equal(hosts[1].stopped, 1, "stopping an already stopped run is idempotent");
});

test("a successful Delegated Session Host.stop clears the approval through its terminal event", async () => {
  let update;
  let activeRunId = null;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        async send({ runId }) { activeRunId = runId; return { disposition: "started" }; },
        async stop() { update({ status: "stopped" }, activeRunId); },
        close() {},
      };
    },
  });
  const run = await controller.dispatch({ provider: "codex", text: "request permission", images: [] });
  update({
    dialog: {
      id: "delegated-stop-approval", method: "permission", title: "Allow command?",
      choices: [{ id: "allow", kind: "allow", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" }],
    },
  }, null);
  assert.equal(controller.sessionState(run.sessionId).waiting?.id, "delegated-stop-approval");

  await controller.stop(run.id);
  assert.equal(run.status, "stopped");
  assert.equal(run.dialog, null);
  assert.equal(run.waiting, null);
  assert.equal(controller.sessionState(run.sessionId).waiting, null);
});
test("a rejected Delegated Session Host.stop leaves the active run and approval intact", async () => {
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        async send() { return { disposition: "started" }; },
        async stop() { throw new Error("abort request failed"); },
        close() {},
      };
    },
  });
  const run = await controller.dispatch({ provider: "codex", text: "request permission", images: [] });
  update({
    dialog: {
      id: "delegated-stop-failure", method: "permission", title: "Allow command?",
      choices: [{ id: "allow", kind: "allow", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" }],
    },
  }, null);

  await assert.rejects(controller.stop(run.id), /abort request failed/);
  assert.equal(run.status, "running", "a failed Host.stop does not falsely settle a Delegation Run locally");
  assert.equal(run.dialog?.id, "delegated-stop-failure");
  assert.equal(controller.sessionState(run.sessionId).waiting?.id, "delegated-stop-failure");
});
test("handled and pending Host receipts settle only at their real terminal boundaries", async () => {
  let update;
  let disposition = "handled";
  let resolveAcceptance;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        async send({ runId }) {
          if (disposition === "handled") {
            update({ status: "completed", result: "command handled" }, runId);
            return { disposition: "handled" };
          }
          return new Promise((resolve) => { resolveAcceptance = () => resolve({ disposition: "pending" }); });
        },
        async stop() {},
        close() {},
      };
    },
  });
  const handled = await controller.dispatch({ provider: "codex", text: "/help", images: [] });
  assert.equal(handled.status, "completed", "handled arrives with the Host's terminal event");

  disposition = "pending";
  const pendingDispatch = controller.dispatch({ provider: "codex", text: "accepted after echo", images: [] });
  await new Promise((resolve) => setImmediate(resolve));
  const pending = controller.runs.at(-1);
  assert.equal(pending.status, "starting", "pending send remains unresolved until its actual acceptance");
  update({ status: "running" }, pending.id);
  resolveAcceptance();
  await pendingDispatch;
  assert.equal(pending.status, "running", "the accepted pending receipt does not leave the run hanging");
});

test("a stopped Host acknowledgement neither steers the prior run nor revives the new run", async () => {
  let sends = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => ({
      async send() {
        sends++;
        return { disposition: sends === 1 ? "started" : "stopped" };
      },
      async stop() {},
      close() {},
    }),
  });

  const prior = await controller.dispatch({ provider: "codex", text: "Keep this run", images: [] });
  const stopped = await controller.dispatch({
    target: { kind: "session", id: prior.sessionId },
    text: "This send was stopped by the Host",
    images: [],
    mode: "auto",
  });

  assert.equal(prior.status, "running", "a stopped acknowledgement did not supersede the earlier run");
  assert.equal(prior.steered, false);
  assert.equal(stopped.status, "stopped", "the new run keeps the Host's stopped disposition");
});

test("stopping while a host starts marks the Delegation Run stopped before sending", async () => {
  const start = deferred();
  let sends = 0;
  let stops = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise.then(() => ({
      async send() { sends++; },
      async stop() { stops++; },
      close() {},
    })),
  });

  const outcome = controller.dispatch({ provider: "codex", text: "Do not send", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  const run = controller.runs[0];
  const stopping = controller.stop(run.id);
  start.resolve();

  assert.equal(await stopping, true);
  const finished = await outcome;
  assert.equal(finished.error.name, "AbortError");
  assert.equal(run.status, "stopped");
  assert.deepEqual({ sends, stops }, { sends: 0, stops: 1 });
});

test("a rejected host start or send rejects dispatch and records a failed Delegation Run", async () => {
  const startFailure = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => { throw new Error("host unavailable"); },
  });
  await assert.rejects(startFailure.dispatch({ provider: "codex", text: "Try", images: [] }), /host unavailable/);
  assert.equal(startFailure.runs[0].status, "failed");
  assert.equal(startFailure.runs[0].error, "host unavailable");

  let failedLinkCloses = 0;
  const sendFailure = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => ({
      async send() { throw new Error("prompt rejected"); },
      async stop() {},
      close() { failedLinkCloses++; },
    }),
  });
  await assert.rejects(sendFailure.dispatch({ provider: "codex", text: "Retry", images: [] }), /prompt rejected/);
  assert.equal(sendFailure.runs[0].status, "failed");
  assert.equal(sendFailure.runs[0].error, "prompt rejected");
  assert.equal(failedLinkCloses, 0, "a rejected send keeps the warm Delegated Session for a retry");
});

test("close disconnects active Delegation Run clients without stopping their warm hosts", async () => {
  const hosts = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => {
      const host = { closed: 0, stopped: 0, async send() { return { disposition: "pending" }; }, async stop() { this.stopped++; }, close() { this.closed++; } };
      hosts.push(host);
      return host;
    },
  });
  const first = await controller.dispatch({ provider: "codex", text: "One", images: [] });
  const second = await controller.dispatch({ provider: "codex", text: "Two", images: [] });

  controller.close();
  controller.close();
  assert.deepEqual(hosts.map(({ closed, stopped }) => ({ closed, stopped })), [
    { closed: 1, stopped: 0 },
    { closed: 1, stopped: 0 },
  ]);
  assert.deepEqual([first.status, second.status], ["running", "running"]);
});

test("a completed Delegation Run keeps its warm session client until the Chat closes", async () => {
  const acknowledgement = deferred();
  const sendStarted = deferred();
  let update;
  let closed = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        send: () => { sendStarted.resolve(); return acknowledgement.promise; },
        async stop() {},
        close() { closed++; },
      };
    },
  });

  const dispatch = controller.dispatch({ provider: "codex", text: "Finish quickly", images: [] });
  await sendStarted.promise;
  update({ status: "completed", result: "Done" });
  assert.equal(closed, 0, "the event channel stays open while send acknowledgement is pending");
  acknowledgement.resolve();
  const run = await dispatch;

  assert.equal(run.status, "completed");
  assert.equal(closed, 0, "a finished run no longer tears the warm session down");
  await controller.close();
  assert.equal(closed, 1, "closing the parent Chat releases the warm client once");
  await controller.close();
  assert.equal(closed, 1, "disposing twice does not close the client twice");
});

test("controller close disconnects a Delegation Run client waiting for send acceptance and rejects future Delegation Runs", async () => {
  const acknowledgement = deferred();
  const sendStarted = deferred();
  let closed = 0;
  let starts = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => {
      starts++;
      return {
        send: () => { sendStarted.resolve(); return acknowledgement.promise; },
        async stop() {},
        close() {
          closed++;
          acknowledgement.reject(new Error("client closed"));
        },
      };
    },
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Waiting for acceptance", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  await sendStarted.promise;

  controller.close();
  assert.equal(closed, 1, "closing the view disconnects a client even if acceptance never arrives");
  await assert.rejects(controller.dispatch({ provider: "codex", text: "After close", images: [] }), /closed/);
  assert.equal(starts, 1);
  const finished = await outcome;
  assert.equal(finished.error.message, "client closed");
  assert.equal(controller.runs[0].status, "failed");
});

test("controller close during startup closes the arriving Delegation Run client without sending", async () => {
  const start = deferred();
  let sends = 0;
  let closed = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise,
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Do not send", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));

  controller.close();
  start.resolve({
    async send() { sends++; },
    async stop() {},
    close() { closed++; },
  });

  const finished = await outcome;
  assert.match(finished.error.message, /closed/);
  assert.equal(controller.runs[0].status, "stopped", "a Chat close during startup is a stop, not a failed task");
  assert.deepEqual({ sends, closed }, { sends: 0, closed: 1 });
});

test("a queued reserved run keeps its Delegated Session available after first host startup fails", async () => {
  const failure = new Error("host unavailable");
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => { throw failure; },
  });

  await assert.rejects(controller.dispatch({ provider: "codex", text: "first queued item", runId: "qrun-start-fail" }), failure);

  const run = controller.runById.get("qrun-start-fail");
  const session = controller.sessions.get(run.sessionId);
  assert.equal(run.status, "failed");
  assert.equal(session.status, "open", "a queue-owned reservation keeps its stable recipient after startup failure");
  assert.equal(controller.resolveRecipient({ target: { kind: "session", id: session.id } })?.recipientId, `delegated:${session.id}`,
    "retry resolves to the same session instead of creating a new one");

  const ordinary = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => { throw failure; },
  });
  await assert.rejects(ordinary.dispatch({ provider: "codex", text: "unreserved prompt" }), failure);
  assert.equal(ordinary.sessions.values().next().value.status, "closed", "the legacy direct path still reaps an unusable first session");
});

test("stopping during host startup records stopped and rejects with AbortError if startup fails", async () => {
  const start = deferred();
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise,
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Cancel while starting", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  const run = controller.runs[0];
  const stopping = controller.stop(run.id);
  start.reject(new Error("host startup interrupted"));

  const stopped = await stopping;
  const finished = await outcome;
  assert.equal(stopped, true);
  assert.equal(finished.error.name, "AbortError");
  assert.equal(run.status, "stopped");
  assert.equal(run.error, null, "a user cancellation during startup is not shown as a failed Delegation Run");
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("caller run ids, recipient state, and terminal callbacks follow one Delegated Session turn", async () => {
  const settled = [];
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    onRecipientSettled: (event) => settled.push(event),
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        store: { state: { phase: "working", capabilities: { steer: true } } },
        async send() { return { disposition: "queued" }; },
        async stop() {}, close() {},
      };
    },
  });

  const run = await controller.dispatch({ provider: "codex", text: "Finish", images: [], runId: "qrun-delegated" });
  const recipientId = `delegated:${run.sessionId}`;
  assert.equal(run.id, "qrun-delegated");
  assert.equal(run.status, "starting", "a host-queued disposition is not a terminal boundary");
  assert.deepEqual(controller.recipientState("delegated:missing"), {
    busy: false, waiting: false, capabilities: { steer: false },
  });
  assert.deepEqual(controller.recipientState(recipientId), {
    busy: true,
    waiting: false,
    capabilities: { steer: true },
  });

  update({ dialog: { id: "question-1", method: "questions", title: "Choose" } }, null);
  assert.equal(controller.recipientState(recipientId).waiting, true);
  assert.deepEqual(settled, [], "interactive confirmation does not settle a queue run");
  update({ status: "completed", result: null, noFinalReply: true, partial: "last readable output" }, run.id);
  update({ status: "completed", result: "late duplicate" }, run.id);
  assert.deepEqual(settled, [{ recipientId, runId: run.id, status: "completed" }]);
  assert.equal(run.noFinalReply, true);
  assert.equal(run.partial, "last readable output");
  assert.equal(run.result, null, "partial output is not promoted to a successful result");
});

test("a rejected steer does not settle the older Delegation Run as stopped", async () => {
  const settled = [];
  let update;
  let sends = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    onRecipientSettled: (event) => settled.push(event),
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        async send() {
          sends++;
          if (sends === 2) throw new Error("steer rejected");
          return { disposition: "started" };
        },
        async stop() {}, close() {},
      };
    },
  });

  const first = await controller.dispatch({ provider: "codex", text: "first", images: [] });
  update({ status: "running" }, first.id);
  await assert.rejects(controller.dispatch({ sessionId: first.sessionId, text: "second", images: [], runId: "qrun-rejected-steer" }), /steer rejected/);
  assert.equal(first.status, "running");
  assert.deepEqual(settled, [{ recipientId: `delegated:${first.sessionId}`, runId: "qrun-rejected-steer", status: "failed" }],
    "only the rejected new run settles; the older run stays active");
  assert.equal(first.status, "running");
});

test("overlapping Delegated Session sends supersede only prior runs after the accepted steer", async () => {
  const firstAck = deferred();
  const secondAck = deferred();
  const sendStarted = [];
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      const acknowledgements = [firstAck, secondAck];
      return {
        send() {
          const gate = acknowledgements.shift();
          sendStarted.push(gate);
          return gate.promise;
        },
        async stop() {}, close() {},
      };
    },
  });
  const resolved = controller.resolveRecipient({ provider: "codex" }, { create: true });
  const firstDispatch = controller.dispatch({ target: resolved.target, text: "first", images: [], runId: "qrun-overlap-1" });
  while (sendStarted.length < 1) await new Promise((resolve) => setImmediate(resolve));
  const secondDispatch = controller.dispatch({ target: resolved.target, text: "second", images: [], runId: "qrun-overlap-2" });
  while (sendStarted.length < 2) await new Promise((resolve) => setImmediate(resolve));
  update({ streamText: "old partial reply" }, "qrun-overlap-1");

  secondAck.resolve({ disposition: "started" });
  const second = await secondDispatch;
  firstAck.resolve({ disposition: "started" });
  const first = await firstDispatch;
  assert.equal(first.status, "stopped");
  assert.equal(first.steered, true);
  assert.equal(first.result, null, "a steered run cannot duplicate partial output as its own reply");
  assert.equal(first.streamText, null);
  assert.equal(second.status, "running", "the first ACK cannot supersede the newer run");
});

test("a Delegated Session terminal can arrive before dispatch acknowledgement", async () => {
  const accepted = deferred();
  const sendStarted = deferred();
  const settled = [];
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    onRecipientSettled: (event) => settled.push(event),
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return {
        send() { sendStarted.resolve(); return accepted.promise; },
        async stop() {}, close() {},
      };
    },
  });

  const resolved = controller.resolveRecipient({ provider: "codex" }, { create: true });
  const repeated = controller.resolveRecipient(resolved.target);
  assert.equal(repeated.recipientId, resolved.recipientId, "Peek and Primary Chat entry paths resolve the same session id");
  const dispatching = controller.dispatch({ target: resolved.target, text: "fast answer", images: [], runId: "qrun-delegation-fast" });
  await sendStarted.promise;
  update({ status: "completed", result: "done" }, "qrun-delegation-fast");
  assert.deepEqual(settled, [{ recipientId: resolved.recipientId, runId: "qrun-delegation-fast", status: "completed" }]);
  accepted.resolve({ disposition: "started" });
  const run = await dispatching;
  assert.equal(run.id, "qrun-delegation-fast");
  assert.equal(run.status, "completed", "the later ack does not revive a completed run");
  assert.equal(settled.length, 1);
});

test("stopping a Delegation Run notifies its queue once", async () => {
  const settled = [];
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    onRecipientSettled: (event) => settled.push(event),
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { async send() { return { disposition: "started" }; }, async stop() {}, close() {} };
    },
  });
  const run = await controller.dispatch({ provider: "codex", text: "stop me", images: [], runId: "qrun-stop" });
  update({ streamText: "last readable text" }, run.id);
  await controller.stop(run.id);
  await controller.stop(run.id);
  assert.equal(run.status, "stopped");
  assert.equal(run.result, "last readable text");
  assert.deepEqual(settled, [{ recipientId: `delegated:${run.sessionId}`, runId: run.id, status: "stopped" }]);
});

test("a rejected cold Delegated Session start keeps the reserved recipient id for continuation", async () => {
  const settled = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    onRecipientSettled: (event) => settled.push(event),
    startHost: async () => { throw new Error("host unavailable"); },
  });
  const resolved = controller.resolveRecipient({ kind: "provider", provider: "codex" }, { create: true });
  await assert.rejects(controller.dispatch({ target: resolved.target, text: "first prompt", images: [], runId: "qrun-cold-rejected" }), /host unavailable/);
  assert.equal(controller.sessionState(resolved.sessionId).status, "open");
  assert.deepEqual(settled, [{ recipientId: resolved.recipientId, runId: "qrun-cold-rejected", status: "failed" }]);
});

test("a Peek external Delegation Run settlement is marked for the active recipient ticket", async () => {
  const settled = [];
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    onRecipientSettled: (event) => settled.push(event),
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { async send() { return { disposition: "started" }; }, async stop() {}, close() {} };
    },
  });
  const first = await controller.dispatch({ provider: "codex", text: "primary dispatch", images: [] });
  update({ status: "completed", result: "done" }, first.id);
  update({ externalTurn: "start", runId: "peek-qrun-9", text: "Peek prompt" }, null);
  update({ status: "stopped", result: "Peek partial" }, "peek-qrun-9");
  assert.deepEqual(settled.at(-1), {
    recipientId: `delegated:${first.sessionId}`, runId: "peek-qrun-9", status: "stopped", external: true,
  });
});

function warmHost() {
  const host = {
    sent: [], starts: 0, stops: 0, shuts: 0, closes: 0,
    async send(payload) { host.sent.push(payload); },
    async stop() { host.stops++; },
    async shutdown() { host.shuts++; },
    close() { host.closes++; },
  };
  return host;
}

test("openSessions and targets list only this Chat's unclosed Delegated Sessions", async () => {
  const started = [];
  const controller = new DelegationController({
    installedProviders: async () => ["claude", "codex"],
    startHost: async (session) => { started.push(session); return warmHost(); },
  });

  const first = await controller.dispatch({ provider: "codex", text: "One", images: [] });
  await controller.dispatch({ provider: "claude", text: "Two", images: [] });
  await controller.dispatch({ provider: "codex", text: "Three", images: [] });

  assert.deepEqual(controller.openSessions().map(({ provider, label }) => ({ provider, label })), [
    { provider: "claude", label: "claude #1" },
    { provider: "codex", label: "codex #1" },
    { provider: "codex", label: "codex #2" },
  ], "existing Delegated Sessions are ordered by provider then number");

  const targets = await controller.targets();
  assert.deepEqual(targets.map((target) => target.kind === "session" ? `session:${target.label}` : `provider:${target.provider}`), [
    "session:claude #1", "session:codex #1", "session:codex #2", "provider:claude", "provider:codex",
  ], "the @ menu lists existing Delegated Sessions alongside new providers");

  await controller.closeSession(first.sessionId);
  assert.deepEqual(controller.openSessions().map(({ label }) => label), ["claude #1", "codex #2"],
    "a closed Delegated Session leaves the @ target list");
  assert.equal(started.length, 3);
});

test("two Chat-scoped controllers never see each other's Delegated Sessions", async () => {
  const make = () => new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => warmHost(),
  });
  const chatA = make();
  const chatB = make();

  const a = await chatA.dispatch({ provider: "codex", text: "A only", images: [] });
  const b = await chatB.dispatch({ provider: "codex", text: "B only", images: [] });

  assert.notEqual(a.sessionId, b.sessionId, "the same provider number in two Chats is two different Delegated Sessions");
  assert.deepEqual(chatA.openSessions().map(({ id }) => id), [a.sessionId]);
  assert.deepEqual(chatB.openSessions().map(({ id }) => id), [b.sessionId]);
  const bTargets = await chatB.targets();
  assert.equal(bTargets.some((target) => target.kind === "session" && target.id === a.sessionId), false,
    "another tab's Delegated Session can never be addressed from this Chat");
});

test("dispatching to an existing Delegated Session reuses its warm host and appends a new card", async () => {
  const hosts = [];
  let time = 10;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => time++,
    startHost: async () => { const host = warmHost(); hosts.push(host); return host; },
  });

  const first = await controller.dispatch({ provider: "codex", text: "Plan the work", images: [] });
  const second = await controller.dispatch({ sessionId: first.sessionId, text: "Now do it", images: [], mode: "auto" });

  assert.equal(hosts.length, 1, "the second run reuses the warm Delegated Session host");
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.label, first.label, "the new card bears the same Delegated Session label");
  assert.deepEqual(controller.runs.map(({ sessionId, label }) => ({ sessionId, label })), [
    { sessionId: first.sessionId, label: "codex #1" },
    { sessionId: first.sessionId, label: "codex #1" },
  ], "both Delegation Runs stay in the parent timeline under one session");
  assert.equal(second.ts > first.ts, true, "the new card is appended later in time");

  const third = await controller.dispatch({ provider: "codex", text: "A separate task", images: [] });
  assert.equal(hosts.length, 2, "a new provider target still starts its own Delegated Session");
  assert.equal(third.label, "codex #2");
  assert.notEqual(third.sessionId, first.sessionId);
});

test("dispatching to a running Delegated Session carries Enter steer and Alt+Enter followUp modes", async () => {
  const sent = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => ({
      async send(payload) { sent.push(payload); },
      async stop() {}, async shutdown() {}, close() {},
    }),
  });

  const first = await controller.dispatch({ provider: "codex", text: "First", images: [] });
  await controller.dispatch({ sessionId: first.sessionId, text: "Steer this", images: [], mode: "auto" });
  await controller.dispatch({ sessionId: first.sessionId, text: "Follow up", images: [], mode: "followUp" });

  assert.deepEqual(sent.map(({ text, mode }) => ({ text, mode })), [
    { text: "First", mode: "auto" },
    { text: "Steer this", mode: "auto" },
    { text: "Follow up", mode: "followUp" },
  ], "queue semantics are forwarded to the host unchanged");
});

test("an explicit Close shuts the warm host down but keeps completed snapshots in the timeline", async () => {
  const hosts = [];
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      const host = warmHost();
      hosts.push(host);
      return host;
    },
  });

  const run = await controller.dispatch({ provider: "codex", text: "Review the diff", images: [] });
  update({ status: "completed", result: "Reviewed" });
  assert.equal(run.status, "completed");

  assert.equal(await controller.closeSession(run.sessionId), true);
  assert.equal(hosts[0].shuts, 1, "Close gracefully shuts the background host down");
  assert.equal(controller.openSessions().length, 0, "the closed session leaves the @ list");
  assert.deepEqual(controller.runs.map(({ id, status, result, sessionClosed }) => ({ id, status, result, sessionClosed })), [
    { id: run.id, status: "completed", result: "Reviewed", sessionClosed: true },
  ], "the completed Delegation Run snapshot stays in the parent timeline");

  await assert.rejects(controller.dispatch({ sessionId: run.sessionId, text: "Again", images: [] }), /closed/);
  assert.equal(await controller.closeSession(run.sessionId), false, "closing twice is a no-op");
  assert.equal(hosts[0].shuts, 1);
});

test("closing the parent Chat gracefully stops every non-promoted Delegated Session host", async () => {
  const hosts = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex", "claude"],
    startHost: async () => { const host = warmHost(); hosts.push(host); return host; },
  });
  const codex = await controller.dispatch({ provider: "codex", text: "One", images: [] });
  await controller.dispatch({ provider: "claude", text: "Two", images: [] });
  await controller.dispatch({ provider: "codex", text: "Three", images: [] });
  controller.markPromoted(codex.sessionId); // #5 detaches a promoted session

  await controller.close();
  assert.deepEqual(hosts.map(({ shuts }) => shuts), [0, 1, 1],
    "a promoted Delegated Session survives the parent Chat close; the rest shut down once");
  await controller.close();
  assert.deepEqual(hosts.map(({ shuts }) => shuts), [0, 1, 1], "closing the Chat is idempotent");
});

test("closing the parent Chat while a session starts shuts the arriving host down without sending", async () => {
  const start = deferred();
  const hosts = [];
  let sends = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise.then(() => {
      const host = warmHost();
      host.send = async () => { sends++; };
      hosts.push(host);
      return host;
    }),
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Do not send", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  const closing = controller.close();
  start.resolve();
  await closing;

  const finished = await outcome;
  assert.equal(finished.error.name, "AbortError");
  assert.deepEqual({ sends, shuts: hosts.map(({ shuts }) => shuts) }, { sends: 0, shuts: [1] },
    "a host that arrived after the Chat closed is shut down, never sent to");
  assert.equal(controller.runs[0].sessionClosed, false,
    "a parent Chat close hibernates the session instead of ending it");
  assert.equal(controller.sessionState(controller.runs[0].sessionId).status, "open");
});

test("concurrent follow-ups to one starting Delegated Session share a single host start", async () => {
  const start = deferred();
  let starts = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => {
      starts++;
      return start.promise.then(() => warmHost());
    },
  });
  const first = controller.dispatch({ provider: "codex", text: "First", images: [] });
  const second = controller.dispatch({ sessionId: controller.runs[0].sessionId, text: "Second", images: [], mode: "followUp" });
  start.resolve();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(starts, 1, "one Delegated Session starts one warm host even under concurrent dispatch");
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(controller.runs.length, 2);
});


test("a new Delegated Session whose host never starts leaves the @ target list", async () => {
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async () => { throw new Error("host unavailable"); },
  });

  await assert.rejects(controller.dispatch({ provider: "codex", text: "Try", images: [] }), /host unavailable/);
  assert.deepEqual(controller.openSessions(), [], "a session that never got a host is not a ghost target");
  const targets = await controller.targets();
  assert.equal(targets.some((target) => target.kind === "session"), false);
  assert.equal(controller.runs[0].status, "failed");
  assert.equal(controller.runs[0].sessionClosed, true, "its failed Delegation Run snapshot is marked closed");
});

test("stopping a brand-new session before it sends also retires its ghost session", async () => {
  const start = deferred();
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: () => start.promise,
  });
  const outcome = controller.dispatch({ provider: "codex", text: "Cancel me", images: [] })
    .then((run) => ({ run }), (error) => ({ error }));
  const run = controller.runs[0];
  await controller.stop(run.id);
  start.reject(new Error("host startup interrupted"));
  const finished = await outcome;

  assert.equal(finished.error.name, "AbortError");
  assert.equal(run.status, "stopped");
  assert.deepEqual(controller.openSessions(), [], "a stopped-before-send session never started, so it is not addressable");
});

test("installed providers are cached across targets and retried after a failure", async () => {
  let calls = 0;
  let fail = true;
  const controller = new DelegationController({
    installedProviders: async () => {
      calls++;
      if (fail) throw new Error("registry warming");
      return ["codex"];
    },
    startHost: async () => warmHost(),
  });

  await assert.rejects(controller.targets(), /registry warming/);
  assert.equal(calls, 1, "a failed provider lookup is not cached");
  fail = false;
  assert.deepEqual((await controller.targets()).map((target) => target.provider), ["codex"]);
  await controller.targets();
  assert.equal(calls, 2, "a successful provider lookup is reused across @ menu updates");
});

test("a host that exits is forgotten and the next Peek relaunches on the saved session file", async () => {
  const hosts = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ sessionFile, onUpdate }) => {
      const host = {
        address: `t-${hosts.length + 1}`,
        alive: true,
        sessionFile,
        onUpdate,
        sent: [],
        async send(payload) { host.sent.push(payload); },
        async stop() {},
        async shutdown() {},
        close() {},
        isAlive() { return host.alive; },
      };
      hosts.push(host);
      return host;
    },
  });

  const run = await controller.dispatch({ provider: "codex", text: "First", images: [] });
  hosts[0].onUpdate({ sessionFile: "/native/delegated.jsonl" }, null);
  hosts[0].onUpdate({
    dialog: {
      id: "dlg-1", method: "permission", title: "Run this?",
      choices: [{ id: "allow", kind: "allow", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" }],
    },
  }, null);
  assert.ok(run.dialog, "the card is blocked on the warm host");

  hosts[0].alive = false;
  assert.equal(controller.sessionState(run.sessionId).terminal, null,
    "a dead host's address is never reported, so the card cannot point at it");

  const peeked = await controller.peek(run.sessionId);
  assert.deepEqual(hosts.map(({ sessionFile }) => sessionFile), [null, "/native/delegated.jsonl"],
    "Peek relaunches the host on the saved native session file");
  assert.equal(peeked.terminal, "t-2");
  assert.equal(run.dialog, null, "the dead host's approval is cleared, nothing can answer it");
  assert.equal(controller.sessionState(run.sessionId).terminal, "t-2");

  hosts[1].onUpdate({ hostExited: true }, null);
  assert.equal(controller.sessionState(run.sessionId).terminal, null);
  await controller.close();
});

test("a Peek-started turn is recorded as a new Delegation Run of the same session", async () => {
  const sent = [];
  const changes = [];
  let update;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    now: () => 100,
    onChange: (runs) => changes.push(runs.length),
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { address: "t-1", async send(payload) { sent.push(payload); }, async stop() {}, close() {}, isAlive: () => true };
    },
  });

  const first = await controller.dispatch({ provider: "codex", text: "Do the first task", images: [], anchorItemId: "item-7" });
  update({ status: "completed", result: "First answer" }, first.id);
  assert.equal(controller.runs.length, 1);

  // A turn can announce `working` before its user item lands: start empty, then
  // adopt the prompt text without a second render for the start itself.
  const before = changes.length;
  const peekItems = [{ id: "peek-tool", kind: "tool", name: "read_file", status: "running" }];
  update({ externalTurn: "start", runId: "x-1", text: "", progress: "Working", processItems: peekItems, lastEventAt: 9000 }, null);
  assert.equal(changes.length, before + 1, "the external start notifies exactly once");
  assert.equal(controller.runs.length, 2, "the Peek turn becomes its own Delegation Run");
  const turn = controller.runs[1];
  assert.equal(turn.sessionId, first.sessionId, "and belongs to the same Delegated Session");
  assert.equal(turn.status, "running");
  assert.equal(turn.anchorItemId, "item-7", "the new run keeps the session card's first anchor");
  assert.equal(turn.text, "");
  assert.deepEqual(turn.processItems, peekItems, "the first Peek frame can carry live provider items");
  assert.equal(turn.lastEventAt, 9000);
  assert.equal(first.status, "completed", "the previous turn's history card stays completed");

  update({ text: "Continue in Peek" }, "x-1");
  assert.equal(turn.text, "Continue in Peek", "a late prompt echo fills the card's summary");
  update({ text: "Do not overwrite it" }, "x-1");
  assert.equal(turn.text, "Continue in Peek");

  update({ progress: { text: "Reading src/main.js" } }, "x-1");
  assert.deepEqual(turn.progress, { text: "Reading src/main.js" });
  update({ status: "completed", result: "Second answer" }, "x-1");
  assert.equal(turn.status, "completed");
  assert.equal(turn.result, "Second answer");
  update({ processItems: [{ id: "late", kind: "tool", name: "old" }], lastEventAt: 9100 }, "x-1");
  assert.deepEqual(turn.processItems, peekItems, "a late frame cannot change a terminal Peek run");
  assert.deepEqual(sent.map(({ text }) => text), ["Do the first task"],
    "a Peek turn must not be sent through this controller's own dispatch path");

  await controller.close();
});

test("a promoted session reports its saved file and relaunches it once its tab's host is gone", async () => {
  const hosts = [];
  const opened = [];
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    openTab: async (target) => opened.push(target),
    startHost: async ({ sessionFile, onUpdate }) => {
      const host = {
        address: `t-${hosts.length + 1}`,
        alive: true,
        sessionFile,
        onUpdate,
        async send() {},
        async stop() {},
        async shutdown() {},
        close() {},
        isAlive() { return host.alive; },
      };
      hosts.push(host);
      return host;
    },
  });

  const run = await controller.dispatch({ provider: "codex", text: "Grow up", images: [] });
  hosts[0].onUpdate({ sessionFile: "/native/grown.jsonl" }, null);
  const promoted = await controller.promote(run.sessionId);
  assert.equal(promoted.ok, true);
  const peeked = await controller.peek(run.sessionId);
  assert.deepEqual(peeked, {
    chat: run.sessionId, provider: "codex", terminal: "t-1", label: "codex #1",
    sessionFile: "/native/grown.jsonl", reason: "promoted",
  }, "Peek on a promoted session still names the tab's conversation and saved file");

  // Promotion released the parent's client: the tab's host is not this Chat's
  // to observe, so a missing tab/host relaunches the saved conversation.
  const reopened = await controller.reopenPromoted(run.sessionId);
  assert.deepEqual(reopened, { ok: true, chat: run.sessionId, terminal: "t-2", provider: "codex", label: "codex #1" });
  assert.deepEqual(hosts.map(({ sessionFile }) => sessionFile), [null, "/native/grown.jsonl"],
    "a closed tab's dead host is relaunched on the saved conversation");
  assert.equal(opened.length, 1, "reopening never promotes twice; the caller focuses the tab");
  await controller.close();
});

test("an external Peek turn inherits the first run anchor, notifies once on start, and accepts late text", async () => {
  let update;
  let changes = 0;
  const controller = new DelegationController({
    installedProviders: async () => ["codex"],
    startHost: async ({ onUpdate }) => {
      update = onUpdate;
      return { address: "t-1", async send() {}, async stop() {}, async shutdown() {}, close() {} };
    },
    onChange: () => { changes += 1; },
  });

  const first = await controller.dispatch({ provider: "codex", text: "Initial", images: [], anchorItemId: "anchor-1" });
  update({ status: "completed", result: "Done" }, first.id);

  const beforeChanges = changes;
  update({ externalTurn: "start", runId: "x-late", text: "", progress: "Working" }, null);
  assert.equal(changes - beforeChanges, 1, "starting an external turn notifies once");
  const external = controller.runs.find((run) => run.id === "x-late");
  assert.ok(external, "the Peek turn is appended");
  assert.equal(external.anchorItemId, "anchor-1", "inherits the session's first run anchor");

  update({ text: "Late Peek prompt" }, "x-late");
  assert.equal(external.text, "Late Peek prompt");
  await controller.close();
});
