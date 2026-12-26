const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { recordRequest, settle } = require("../helpers/request-fixture");
const path = require("path");
const manifest = require("../../package.json");
let main;
let VariablesSession;
let VariablesPane;
const DESERIALIZER = "jupyter-variables/VariablesPane";
function fakeKernel() {
  return {
    displayName: "Python 3",
    language: "python",
    destroyed: false,
    request(specification) {
      return recordRequest(this, specification);
    },
    onDidBecomeIdle: () => ({
      dispose() {},
    }),
    generation: 0,
    onDidChangeGeneration: () => ({
      dispose() {},
    }),
  };
}
function fakeProvider(kernel) {
  let disposedSubscriptions = 0;
  return {
    get disposedSubscriptions() {
      return disposedSubscriptions;
    },
    getActiveKernel: () => kernel,
    onDidChangeKernel: () => ({
      dispose: () => disposedSubscriptions++,
    }),
    onDidRemoveKernel: () => ({
      dispose: () => disposedSubscriptions++,
    }),
  };
}

// Workspace state is restored before initial package activation. The pane may
// therefore be built by its deserializer before commands, openers, and consumed
// services are registered.
describe("restoring the Variables pane", () => {
  let loadedPackage = null;
  beforeEach(() => {
    main = require("../../lib/main");
    VariablesSession = require("../../lib/variables-session");
    VariablesPane = require("../../lib/variables-pane");
  });
  afterEach(async () => {
    if (loadedPackage && lumine.packages.isPackageActive(loadedPackage.name)) {
      await lumine.packages.deactivatePackage(loadedPackage.name);
    } else {
      main.deactivate();
    }
    if (loadedPackage && lumine.packages.isPackageLoaded(loadedPackage.name)) {
      await lumine.packages.unloadPackage(loadedPackage.name);
    }
    loadedPackage = null;
  });
  it("adopts the session's restored item once without scanning unrelated tabs", (t) => {
    main.initialize();
    const workspace = lumine.workspace;
    const item = new VariablesPane(main.getSession());
    workspace.getRightDock().getActivePane().addItem(item);
    const scan = t.mock.method(workspace, "getPaneItems");
    const lookup = t.mock.method(workspace, "getPaneItemsForURI");
    assert.equal(main.deserializeVariablesPane(), item);
    assert.equal(main.deserializeVariablesPane(), item);
    assert.deepEqual(
      lookup.mock.calls.map((call) => call.arguments),
      [[main.VARIABLES_URI]],
    );
    assert.equal(scan.mock.callCount(), 0);
    main.deactivate();
    assert.equal(item.isDestroyed(), true);
    assert.equal(workspace.paneForItem(item), undefined);
  });

  it("does not adopt or destroy a different session's item with the same URI", () => {
    const other = new VariablesSession();
    const item = new VariablesPane(other);
    try {
      lumine.workspace.getLeftDock().getActivePane().addItem(item);
      const current = main.deserializeVariablesPane();
      assert.notEqual(current, item);
      main.deactivate();
      assert.equal(current.isDestroyed(), true);
      assert.equal(item.isDestroyed(), false);
    } finally {
      item.destroy();
      other.destroy();
    }
  });

  it("retains a new session opened during the previous session's teardown", () => {
    main.activate();
    const item = main.deserializeVariablesPane();
    lumine.workspace.getRightDock().getActivePane().addItem(item);
    const previous = main.consumeJupyterOutput({});
    const service = {};
    let replacement;
    item.onDidDestroy(() => {
      replacement = main.deserializeVariablesPane();
      main.consumeJupyterOutput(service);
    });
    main.deactivate();
    previous.dispose();
    assert.equal(require("../../lib/output-renderer").get(), service);
    assert.equal(item.session.destroyed, true);
    assert.equal(main.getSession(), replacement.session);
    assert.notEqual(replacement.session, item.session);
    assert.equal(main.deserializeVariablesPane(), replacement);
    assert.equal(replacement.isDestroyed(), false);
  });

  it("releases the tab and session even when the component fails during cleanup", (t) => {
    main.activate();
    const item = main.deserializeVariablesPane();
    lumine.workspace.getRightDock().getActivePane().addItem(item);
    const destroy = item.component.destroy.bind(item.component);
    t.mock.method(item.component, "destroy", () => {
      destroy();
      throw new Error("component cleanup failed");
    });
    assert.throws(() => main.deactivate(), { message: "component cleanup failed" });
    assert.equal(item.session.destroyed, true);
    assert.equal(item.emitter.disposed, true);
    assert.equal(lumine.workspace.paneForItem(item), undefined);
  });

  it("declares the deserializer method named by its serialized state", async () => {
    assert.equal(manifest.deserializers[DESERIALIZER], "deserializeVariablesPane");
    assert.equal(typeof main.deserializeVariablesPane, "function");
  });
  it("serializes only the pane's identity", async () => {
    main.initialize();
    await settle();
    const item = main.deserializeVariablesPane();
    assert.deepEqual(item.serialize(), {
      deserializer: DESERIALIZER,
    });
    assert.equal(item.getDefaultLocation(), "right");
    assert.deepEqual(item.getAllowedLocations(), ["right", "left"]);
  });
  it("round-trips through the manifest-registered proxy before activation", async (t) => {
    const sourceSession = new VariablesSession();
    const source = new VariablesPane(sourceSession);
    const state = source.serialize();
    source.destroy();
    await settle();
    sourceSession.destroy();
    await settle();
    t.mock.method(lumine.packages, "hasActivatedInitialPackages", () => false);
    await settle();
    loadedPackage = lumine.packages.loadPackage(path.resolve(__dirname, "../../spec", ".."));
    const restored = lumine.deserializers.deserialize(state);
    main = loadedPackage.mainModule;
    assert.ok(restored);
    assert.deepEqual(restored.serialize(), state);
    assert.equal(restored.session, main.getSession());
    assert.equal(loadedPackage.mainInitialized, true);
    assert.equal(loadedPackage.mainActivated, false);
  });
  it("keeps the restored pane and its session when activation follows", async () => {
    main.initialize();
    await settle();
    const restored = main.deserializeVariablesPane();
    const initializedSession = main.getSession();
    main.activate();
    await settle();
    assert.equal(main.getSession(), initializedSession);
    assert.equal(restored.session, initializedSession);
    assert.equal(main.deserializeVariablesPane(), restored);
  });
  it("wires a late kernel provider into the restored session and removes the tab on loss", async () => {
    main.initialize();
    await settle();
    const restored = main.deserializeVariablesPane();
    const initializedSession = main.getSession();
    main.activate();
    await settle();
    assert.equal(
      await lumine.workspace.open(main.VARIABLES_URI, {
        searchAllPanes: true,
      }),
      restored,
    );
    const kernel = fakeKernel();
    const provider = fakeProvider(kernel);
    const service = main.consumeJupyterKernel(provider);
    assert.equal(main.getSession(), initializedSession);
    assert.equal(restored.session, initializedSession);
    assert.equal(initializedSession.provider, provider);
    assert.equal(initializedSession.kernel, kernel);
    service.dispose();
    await settle();
    assert.equal(provider.disposedSubscriptions, 2);
    assert.notEqual(restored.destroyed, true);
    assert.ok(lumine.workspace.getPaneItems().includes(restored));
  });
  it("creates a new singleton after the restored pane is closed", async () => {
    main.initialize();
    await settle();
    const first = main.deserializeVariablesPane();
    first.destroy();
    await settle();
    assert.notEqual(main.deserializeVariablesPane(), first);
  });
  it("destroys the restored component and session once on deactivation", async (t) => {
    main.initialize();
    await settle();
    const item = main.deserializeVariablesPane();
    const session = main.getSession();
    t.mock.method(item.component, "destroy");
    await settle();
    t.mock.method(session, "destroy");
    await settle();
    main.activate();
    await settle();
    main.deactivate();
    await settle();
    assert.equal(item.component.destroy.mock.callCount(), 1);
    assert.equal(session.destroy.mock.callCount(), 1);
  });
});
