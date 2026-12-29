const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { recordRequest, settle } = require("../helpers/request-fixture");
const path = require("path");
const { Disposable } = require("lumine");
function kernel(id) {
  return {
    id,
    language: "python",
    displayName: "Python 3",
    destroyed: false,
    executionState: "idle",
    executionCount: 3,
    lastExecutionTime: "2026-10-02T10:00:00.000Z",
    request: mock.fn(),
    onDidBecomeIdle: mock.fn(() => new Disposable()),
    generation: 0,
    onDidChangeGeneration: () => ({
      dispose() {},
    }),
  };
}
function provider(kernels) {
  const listeners = {
    changed: [],
    removed: [],
  };
  return {
    listeners,
    getActiveKernel: () => kernels[0],
    getRunningKernels: () => kernels,
    onDidChangeKernel(callback) {
      listeners.changed.push(callback);
      return new Disposable();
    },
    onDidRemoveKernel(callback) {
      listeners.removed.push(callback);
      return new Disposable();
    },
  };
}
describe("cached variable MCP tools", () => {
  let session;
  let kernels;
  let tools;
  let maxBytes;
  beforeEach(() => {
    const VariablesSession = require("../../lib/variables-session");
    const { createTools, MAX_RESPONSE_BYTES } = require("../../lib/mcp-tools");
    session = new VariablesSession();
    kernels = [kernel("first"), kernel("second")];
    session.setProvider(provider(kernels));
    tools = Object.fromEntries(createTools(() => session).map((tool) => [tool.name, tool]));
    maxBytes = MAX_RESPONSE_BYTES;
  });
  afterEach(() => session.destroy());
  it("requires an explicit kernel and never creates or refreshes an inactive store", () => {
    assert.throws(() => tools.ListJupyterVariables.execute({}), /kernelId/);
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "second",
      }).status,
      "cache-unavailable",
    );
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "missing",
      }).status,
      "kernel-not-found",
    );
    assert.equal(session.stores.size, 0);
    assert.equal(kernels[1].request.mock.callCount(), 0);
    assert.equal(kernels[1].onDidBecomeIdle.mock.callCount(), 0);
    assert.equal(tools.ListJupyterVariables.annotations.readOnlyHint, true);
  });
  it("reads the requested kernel, ignores the panel filter and detaches its snapshot", async () => {
    session.storeFor(kernels[0]).setVariables([
      {
        name: "wrong",
        type: "int",
        repr: {
          text: "1",
        },
      },
    ]);
    await settle();
    const store = session.storeFor(kernels[1]);
    store.setVariables([
      {
        name: "frame",
        type: "DataFrame",
        repr: {
          text: "(3, 2)",
          html: "<table></table>",
          png: "large-image",
        },
      },
    ]);
    await settle();
    store.setFilterText("does-not-match");
    await settle();
    const result = tools.GetJupyterVariable.execute({
      kernelId: "second",
      name: "frame",
    });
    assert.equal(result.status, "available");
    assert.match(result.cachedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(result.stale, false);
    assert.equal(result.variable.repr.png, undefined);
    result.variable.repr.text = "changed";
    result.variable.availableRepresentations.push("bogus");
    await settle();
    assert.equal(store.variables[0].repr.text, "(3, 2)");
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "second",
      }).variables.length,
      1,
    );
    assert.equal(kernels[1].request.mock.callCount(), 0);
  });
  it("reports bounded LaTeX only for the requested cached preview", () => {
    const store = session.storeFor(kernels[0]);
    store.setVariables([{ name: "formula", type: "Math", repr: { text: "<Math>" } }]);
    store.preview = { name: "formula", repr: { latex: "$" + "x".repeat(200) + "$" } };
    const args = { kernelId: "first", maxChars: 64 };
    const { variable } = tools.GetJupyterVariable.execute({ ...args, name: "formula" });
    assert.deepEqual(variable.availableRepresentations, ["text/plain", "text/latex"]);
    assert.equal(variable.repr.latex.length, 64);
    assert.equal(variable.truncated, true);
    assert.equal(tools.ListJupyterVariables.execute(args).variables[0].repr.latex, undefined);
    assert.equal(kernels[0].request.mock.callCount(), 0);
  });
  it("distinguishes a missing cache from a successfully cached empty namespace", async () => {
    const store = session.storeFor(kernels[0]);
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "first",
      }).status,
      "cache-unavailable",
    );
    store.setVariables([]);
    await settle();
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "first",
      }).status,
      "available",
    );
    assert.equal(
      tools.GetJupyterVariable.execute({
        kernelId: "first",
        name: "absent",
      }).status,
      "not-found",
    );
  });
  it("reports non-Python kernels explicitly instead of claiming their empty panel cache is a namespace", async () => {
    kernels[0].language = "julia";
    session.storeFor(kernels[0]).setVariables([]);
    await settle();
    const result = tools.ListJupyterVariables.execute({
      kernelId: "first",
    });
    assert.equal(result.status, "unsupported-kernel");
    assert.ok(result.reason.includes("Python"));
    assert.equal(kernels[0].request.mock.callCount(), 0);
  });
  it("marks known changes and failed refreshes stale and unknown baselines uncertain", async () => {
    const store = session.storeFor(kernels[0]);
    store.setVariables([
      {
        name: "value",
        type: "int",
        repr: {
          text: "3",
        },
      },
    ]);
    await settle();
    kernels[0].executionCount++;
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "first",
      }).stale,
      true,
    );
    store.setVariables(store.variables);
    await settle();
    store.lastRefreshError = "kernel unavailable";
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "first",
      }).stale,
      true,
    );
    store.lastRefreshError = null;
    kernels[0].executionCount = undefined;
    store.setVariables(store.variables);
    await settle();
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "first",
      }).stale,
      null,
    );
  });
  it("reports a deferred edit refresh as stale without starting it from a cache read", async (t) => {
    session.setViewActive(true);
    await settle();
    const store = session.storeFor(kernels[0]);
    store.setVariables([
      {
        name: "value",
        type: "int",
        repr: {
          text: "3",
        },
      },
    ]);
    await settle();
    store.autoRefresh = true;
    kernels[0].request = t.mock.fn((specification) => {
      const handle = recordRequest(kernels[0], specification);
      handle.finish();
      return handle;
    });
    store.editVariable("value", "4");
    await settle();
    kernels[0].request.mock.resetCalls();
    const result = tools.ListJupyterVariables.execute({
      kernelId: "first",
    });
    assert.equal(result.stale, true);
    assert.equal(result.refreshing, true);
    assert.equal(result.variables[0].repr.text, "3");
    assert.equal(kernels[0].request.mock.callCount(), 0);
  });
  it("paginates and bounds encoded response bytes, including escaped and Unicode text", async () => {
    const store = session.storeFor(kernels[0]);
    store.setVariables(
      Array.from(
        {
          length: 200,
        },
        (_, index) => ({
          name: `v${index}`,
          type: "str",
          repr: {
            text: "\0🦉".repeat(8000),
            html: "x".repeat(8000),
          },
        }),
      ),
    );
    await settle();
    const result = tools.ListJupyterVariables.execute({
      kernelId: "first",
      limit: 200,
      maxChars: 8000,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= maxBytes);
    assert.equal(result.responseLimited, true);
    assert.equal(result.nextOffset, result.variables.length);
    assert.equal(result.variables[0].truncated, true);
    const next = tools.ListJupyterVariables.execute({
      kernelId: "first",
      offset: result.nextOffset,
      limit: 1,
    });
    assert.equal(next.variables[0].name, `v${result.nextOffset}`);
    const single = tools.GetJupyterVariable.execute({
      kernelId: "first",
      name: "v0",
      maxChars: 8000,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(single), "utf8") <= maxBytes);
    assert.throws(
      () =>
        tools.ListJupyterVariables.execute({
          kernelId: "first",
          limit: 100000,
        }),
      /limit/,
    );
  });
  it("drops old caches on provider replacement and ignores disposed-provider events", async () => {
    const previous = session.provider;
    session.storeFor(kernels[0]).setVariables([]);
    await settle();
    const next = provider(kernels);
    session.setProvider(next);
    await settle();
    previous.listeners.changed[0](kernel("old"));
    await settle();
    previous.listeners.removed[0](kernels[0]);
    await settle();
    assert.equal(session.kernel, kernels[0]);
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "first",
      }).status,
      "cache-unavailable",
    );
    session.setProvider(null);
    await settle();
    assert.equal(
      tools.ListJupyterVariables.execute({
        kernelId: "first",
      }).status,
      "provider-unavailable",
    );
  });
});
describe("variable MCP service registration", () => {
  let pkg;
  let consumer;
  let kernelService;
  const registered = new Map();
  afterEach(async () => {
    if (pkg && lumine.packages.isPackageActive(pkg.name))
      await lumine.packages.deactivatePackage(pkg.name);
    consumer?.dispose();
    kernelService?.dispose();
    if (pkg && lumine.packages.isPackageLoaded(pkg.name))
      await lumine.packages.unloadPackage(pkg.name);
    pkg = consumer = kernelService = null;
    registered.clear();
  });
  it("publishes and unregisters tools with the package without evaluating inactive panels", async () => {
    consumer = lumine.packages.serviceHub.consume("mcp.tools", "^1.0.0", (tools) => {
      const own = tools.filter((tool) =>
        ["ListJupyterVariables", "GetJupyterVariable"].includes(tool.name),
      );
      for (const tool of own) registered.set(tool.name, tool);
      return new Disposable(() => {
        for (const tool of own) registered.delete(tool.name);
      });
    });
    const source = kernel("service-kernel");
    kernelService = lumine.packages.serviceHub.provide(
      "jupyter.kernel",
      "1.0.0",
      provider([source]),
    );
    pkg = lumine.packages.loadPackage(path.resolve(__dirname, "../../spec", ".."));
    await lumine.packages.activatePackage(pkg.name);
    await Promise.resolve();
    const main = pkg.mainModule;
    const tool = registered.get("ListJupyterVariables");
    assert.notEqual(tool, undefined);
    assert.equal(
      tool.execute({
        kernelId: source.id,
      }).status,
      "cache-unavailable",
    );
    assert.equal(main.getSession().stores.size, 0);
    assert.equal(source.request.mock.callCount(), 0);
    kernelService.dispose();
    await settle();
    assert.equal(
      tool.execute({
        kernelId: source.id,
      }).status,
      "provider-unavailable",
    );
    await lumine.packages.deactivatePackage(pkg.name);
    assert.equal(registered.size, 0);
    assert.equal(
      tool.execute({
        kernelId: source.id,
      }).status,
      "provider-unavailable",
    );
    await lumine.packages.activatePackage(pkg.name);
    assert.equal(registered.size, 2);
  });
  it("does not let an older edge for the same provider object clear a new connection", async () => {
    const main = require("../../lib/main");
    main.initialize();
    await settle();
    const source = provider([kernel("same")]);
    const old = main.consumeJupyterKernel(source);
    const current = main.consumeJupyterKernel(source);
    old.dispose();
    await settle();
    assert.equal(main.getSession().provider, source);
    current.dispose();
    await settle();
    assert.equal(main.getSession().provider, null);
    main.deactivate();
    await settle();
  });
});
