const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { recordRequest, settle } = require("../helpers/request-fixture");
let VariablesStore;
function kernel() {
  const requests = [];
  const idle = new Set();
  return {
    language: "python",
    executionCount: 3,
    lastExecutionTime: "unchanged",
    destroyed: false,
    requests,
    idle,
    request(specification) {
      return recordRequest(this, specification);
    },
    onDidBecomeIdle(callback) {
      idle.add(callback);
      return {
        dispose: () => idle.delete(callback),
      };
    },
    emitIdle() {
      for (const callback of [...idle]) callback();
    },
    generation: 0,
    onDidChangeGeneration: () => ({
      dispose() {},
    }),
  };
}
function snapshot(request, value = 0) {
  request.receive({
    output_type: "stream",
    name: "stdout",
    text: JSON.stringify([
      {
        name: "value",
        type: "int",
        repr: {
          text: String(value),
        },
      },
    ]),
  });
  request.receive({
    output_type: "status",
    execution_state: "idle",
  });
}
function edited(request, idleFirst = false) {
  const idle = {
    output_type: "status",
    execution_state: "idle",
  };
  const reply = {
    stream: "status",
    data: "ok",
  };
  request.receive(idleFirst ? idle : reply);
  request.receive(idleFirst ? reply : idle);
}
describe("edit refresh coalescing", () => {
  let source;
  let store;
  const scans = () => source.requests.filter((request) => request.watch);
  const edits = () => source.requests.filter((request) => !request.watch);
  let clock;

  function enableAuto() {
    store.toggleAutoRefresh();
    snapshot(scans()[0]);
    return settle();
  }

  function startEdit(value = "42") {
    store.editVariable("value", value);
    return settle();
  }

  async function completeAutoEdit() {
    await enableAuto();
    await startEdit();
    edited(edits()[0]);
    await settle();
  }

  async function editDuringInitialScan() {
    store.toggleAutoRefresh();
    await settle();
    await startEdit();
    edited(edits()[0]);
    await settle();
    source.emitIdle();
    await settle();
  }

  async function autoEditAwaitingReply() {
    await enableAuto();
    await startEdit();
    const edit = edits()[0];
    edit.receive({ output_type: "status", execution_state: "idle" });
    await settle();
    return edit;
  }

  function advance(ms) {
    clock.tick(ms);
    return settle();
  }

  beforeEach((t) => {
    clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout"] });
    VariablesStore = require("../../lib/variables-store").VariablesStore;
    source = kernel();
    store = new VariablesStore(source);
  });
  afterEach(() => store.destroy());
  it("uses the Auto idle scan for an edit in either protocol channel order", async () => {
    await enableAuto();
    for (const idleFirst of [false, true]) {
      const before = scans().length;
      store.editVariable("value", "42");
      await settle();
      edited(edits().at(-1), idleFirst);
      await settle();
      assert.equal(scans().length, before);
      assert.equal(store.refreshing, true);
      source.emitIdle();
      await settle();
      assert.equal(scans().length, before + 1);
      snapshot(scans().at(-1), 42);
      await settle();
      await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
      assert.equal(scans().length, before + 1);
      assert.equal(store.refreshing, false);
    }
  });
  it("does not add a fallback when Auto refreshed after idle but before a late shell reply", async () => {
    const edit = await autoEditAwaitingReply();
    await advance(200);
    source.emitIdle();
    await settle();
    snapshot(scans().at(-1), 42);
    await settle();
    await advance(150);
    edit.receive({
      stream: "status",
      data: "ok",
    });
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
    assert.equal(scans().length, 2);
    assert.equal(store._editRefreshTimer, null);
    assert.equal(store.variables[0].repr.text, "42");
  });
  it("keeps the fallback when a scan after the edit's idle failed", async () => {
    const edit = await autoEditAwaitingReply();
    source.emitIdle();
    await settle();
    scans().at(-1).receive({
      output_type: "error",
      evalue: "temporarily unavailable",
    });
    await settle();
    edit.receive({
      stream: "status",
      data: "ok",
    });
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS);
    assert.equal(scans().length, 3);
  });
  it("refreshes once through the fallback when a watch suppresses the idle notification", async () => {
    await completeAutoEdit();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS - 1);
    assert.equal(scans().length, 1);
    await advance(1);
    assert.equal(scans().length, 2);
    snapshot(scans()[1], 42);
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
    assert.equal(scans().length, 2);
  });
  it("lets a manual refresh consume the edit fallback", async () => {
    await completeAutoEdit();
    store.fetchVariables();
    await settle();
    snapshot(scans().at(-1), 42);
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
    assert.equal(scans().length, 2);
    assert.equal(store._editRefreshTimer, null);
  });
  it("coalesces concurrent completed edits into one bounded fallback", async () => {
    await enableAuto();
    await startEdit("41");
    await startEdit();
    edited(edits()[0]);
    await settle();
    await advance(150);
    edited(edits()[1], true);
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS - 1);
    assert.equal(scans().length, 1);
    await advance(1);
    assert.equal(scans().length, 2);
    snapshot(scans()[1], 42);
    await settle();
    assert.equal(store.variables[0].repr.text, "42");
  });
  it("queues only one trailing scan for many idle and manual requests during a scan", async () => {
    store.toggleAutoRefresh();
    await settle();
    for (let index = 0; index < 5; index++) {
      source.emitIdle();
      await settle();
      store.fetchVariables();
      await settle();
    }
    assert.equal(scans().length, 1);
    snapshot(scans()[0], 1);
    await settle();
    assert.equal(store.refreshing, true);
    await Promise.resolve();
    assert.equal(scans().length, 2);
    snapshot(scans()[1], 2);
    await settle();
    await Promise.resolve();
    assert.equal(scans().length, 2);
    assert.equal(store.variables[0].repr.text, "2");
    assert.equal(store.refreshing, false);
  });
  it("does not lose an edit refresh behind an older namespace scan", async () => {
    await editDuringInitialScan();
    assert.equal(scans().length, 1);
    assert.equal(store._editRefreshTimer, null);
    snapshot(scans()[0], 0);
    await settle();
    await Promise.resolve();
    assert.equal(scans().length, 2);
    snapshot(scans()[1], 42);
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
    assert.equal(scans().length, 2);
    assert.equal(store.variables[0].repr.text, "42");
  });
  it("consumes a trailing invalidation after a failed scan without reopening the old latch", async () => {
    store.toggleAutoRefresh();
    await settle();
    source.emitIdle();
    await settle();
    const previous = scans()[0];
    previous.receive({
      output_type: "error",
      evalue: "scan failed",
    });
    await settle();
    await Promise.resolve();
    assert.equal(scans().length, 2);
    previous.receive({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.equal(store._fetching, true);
    snapshot(scans()[1], 42);
    await settle();
    assert.equal(store.lastRefreshError, null);
  });
  it("keeps foreign and silent idle changes authoritative even with unchanged cache metadata", async () => {
    await enableAuto();
    const count = store.cachedExecutionCount;
    const time = store.cachedExecutionTime;
    source.emitIdle();
    await settle();
    snapshot(scans()[1], 42);
    await settle();
    assert.equal(source.executionCount, count);
    assert.equal(source.lastExecutionTime, time);
    assert.equal(scans().length, 2);
    assert.equal(store.variables[0].repr.text, "42");
  });
  it("cancels a hidden panel's fallback and refreshes when it is shown again", async () => {
    await completeAutoEdit();
    store.setActive(false);
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
    assert.equal(scans().length, 1);
    assert.equal(store._editRefreshTimer, null);
    assert.equal(store.refreshing, false);
    store.setActive(true);
    await settle();
    assert.equal(scans().length, 2);
  });
  it("does not arm an automatic fallback when the edit completes after hiding", async () => {
    await enableAuto();
    await startEdit();
    store.setActive(false);
    await settle();
    edited(edits()[0]);
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
    assert.equal(scans().length, 1);
    assert.equal(store._editRefreshTimer, null);
  });
  it("cancels queued and timed refreshes on destroy", async () => {
    await editDuringInitialScan();
    snapshot(scans()[0]);
    store.destroy();
    await settle();
    await Promise.resolve();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
    assert.equal(scans().length, 1);
    assert.equal(store._editRefreshTimer, null);
    assert.equal(store.refreshing, false);
    assert.equal(source.idle.size, 0);
  });
  it("refreshes immediately when Auto is switched off during the fallback", async () => {
    await completeAutoEdit();
    store.toggleAutoRefresh();
    await settle();
    assert.equal(scans().length, 2);
    snapshot(scans()[1], 42);
    await settle();
    await advance(VariablesStore.EDIT_REFRESH_FALLBACK_MS * 2);
    assert.equal(scans().length, 2);
    assert.equal(store._editRefreshTimer, null);
    assert.equal(source.idle.size, 0);
  });
  it("preserves explicit Auto-off edit refreshes even after the panel hides", async () => {
    await startEdit();
    store.setActive(false);
    await settle();
    edited(edits()[0]);
    await settle();
    assert.equal(scans().length, 1);
    assert.equal(store._editRefreshTimer, null);
  });
});
