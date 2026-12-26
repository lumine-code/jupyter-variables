const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { VariablesStore } = require("../../lib/variables-store");
const { recordRequest, generationKernel, settle } = require("../helpers/request-fixture");

function kernel() {
  return generationKernel({
    language: "python",
    requests: [],
    request(specification) {
      return recordRequest(this, specification);
    },
    onDidBecomeIdle: () => ({ dispose() {} }),
  });
}
describe("owned namespace requests", () => {
  let source, store;
  beforeEach(() => {
    source = kernel();
    store = new VariablesStore(source);
  });
  afterEach(() => store.destroy());

  it("disposes an outstanding read when its visible owner goes away", async () => {
    store.fetchVariables();
    const request = source.requests[0];
    store.setActive(false);
    await settle();
    assert.equal(request.disposed, true);
    assert.equal(store.refreshing, false);
  });
  it("keeps the last namespace on a timed out refresh", async () => {
    store.setVariables([{ name: "cached", repr: { text: "42" } }]);
    store.fetchVariables();
    source.requests[0].finish({ status: "timeout" });
    await settle();
    assert.equal(store.variables[0].name, "cached");
    assert.ok(store.lastRefreshError.includes("timeout"));
    assert.equal(store.refreshing, false);
  });
  it("retires both read and edit observations when the session generation changes", async () => {
    store.fetchVariables();
    store.editVariable("value", "42");
    assert.deepEqual(
      source.requests.map((request) => request.specification.purpose),
      ["query", "user"],
    );
    source.advanceGeneration();
    await settle();
    assert.equal(
      source.requests.every((request) => request.disposed),
      true,
    );
    assert.equal(store.cachedAt, null);
    assert.deepEqual(store.variables, []);
    assert.equal(store.refreshing, false);
  });
});
