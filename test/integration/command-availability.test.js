const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("lumine");
describe("variable refresh availability", () => {
  it("reads the existing session kernel without constructing its namespace store", async () => {
    const main = require("../../lib/main");
    main.initialize();
    main.activate();
    const target = lumine.workspace.getElement();
    const available = () => lumine.commands.canDispatch(target, "jupyter-variables:refresh");
    let edge;
    try {
      assert.equal(available(), false);
      const kernel = { language: "python", onDidBecomeIdle: () => new Disposable() };
      edge = main.consumeJupyterKernel({
        getActiveKernel: () => kernel,
        onDidChangeKernel: () => new Disposable(),
        onDidRemoveKernel: () => new Disposable(),
      });
      await Promise.resolve();
      assert.equal(available(), true);
      kernel.language = "julia";
      assert.equal(available(), false);
      edge.dispose();
      assert.equal(available(), false);
    } finally {
      edge?.dispose();
      main.deactivate();
    }
  });
});
