const { recordRequest, settle } = require("./request-fixture");
const path = require("path");
const manifest = require("../package.json");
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
    main = require("../lib/main");
    VariablesSession = require("../lib/variables-session");
    VariablesPane = require("../lib/variables-pane");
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
  it("adopts the session's restored item once without scanning unrelated tabs", () => {
    main.initialize();
    const workspace = lumine.workspace;
    const item = new VariablesPane(main.getSession());
    workspace.getRightDock().getActivePane().addItem(item);
    const scan = spyOn(workspace, "getPaneItems").and.callThrough();
    const lookup = spyOn(workspace, "getPaneItemsForURI").and.callThrough();
    expect(main.deserializeVariablesPane()).toBe(item);
    expect(main.deserializeVariablesPane()).toBe(item);
    expect(lookup).toHaveBeenCalledOnceWith(main.VARIABLES_URI);
    expect(scan).not.toHaveBeenCalled();
    main.deactivate();
    expect(item.isDestroyed()).toBeTrue();
    expect(workspace.paneForItem(item)).toBeUndefined();
  });

  it("does not adopt or destroy a different session's item with the same URI", () => {
    const other = new VariablesSession();
    const item = new VariablesPane(other);
    try {
      lumine.workspace.getLeftDock().getActivePane().addItem(item);
      const current = main.deserializeVariablesPane();
      expect(current).not.toBe(item);
      main.deactivate();
      expect(current.isDestroyed()).toBeTrue();
      expect(item.isDestroyed()).toBeFalse();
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
    expect(require("../lib/output-renderer").get()).toBe(service);
    expect(item.session.destroyed).toBeTrue();
    expect(main.getSession()).toBe(replacement.session);
    expect(replacement.session).not.toBe(item.session);
    expect(main.deserializeVariablesPane()).toBe(replacement);
    expect(replacement.isDestroyed()).toBeFalse();
  });

  it("releases the tab and session even when the component fails during cleanup", () => {
    main.activate();
    const item = main.deserializeVariablesPane();
    lumine.workspace.getRightDock().getActivePane().addItem(item);
    const destroy = item.component.destroy.bind(item.component);
    spyOn(item.component, "destroy").and.callFake(() => {
      destroy();
      throw new Error("component cleanup failed");
    });
    expect(() => main.deactivate()).toThrowError("component cleanup failed");
    expect(item.session.destroyed).toBeTrue();
    expect(item.emitter.disposed).toBeTrue();
    expect(lumine.workspace.paneForItem(item)).toBeUndefined();
  });

  it("declares the deserializer method named by its serialized state", async () => {
    expect(manifest.deserializers[DESERIALIZER]).toBe("deserializeVariablesPane");
    expect(typeof main.deserializeVariablesPane).toBe("function");
  });
  it("serializes only the pane's identity", async () => {
    main.initialize();
    await settle();
    const item = main.deserializeVariablesPane();
    expect(item.serialize()).toEqual({
      deserializer: DESERIALIZER,
    });
    expect(item.getDefaultLocation()).toBe("right");
    expect(item.getAllowedLocations()).toEqual(["right", "left"]);
  });
  it("round-trips through the manifest-registered proxy before activation", async () => {
    const sourceSession = new VariablesSession();
    const source = new VariablesPane(sourceSession);
    const state = source.serialize();
    source.destroy();
    await settle();
    sourceSession.destroy();
    await settle();
    spyOn(lumine.packages, "hasActivatedInitialPackages").and.returnValue(false);
    await settle();
    loadedPackage = lumine.packages.loadPackage(path.resolve(__dirname, ".."));
    const restored = lumine.deserializers.deserialize(state);
    main = loadedPackage.mainModule;
    expect(restored).toBeTruthy();
    expect(restored.serialize()).toEqual(state);
    expect(restored.session).toBe(main.getSession());
    expect(loadedPackage.mainInitialized).toBe(true);
    expect(loadedPackage.mainActivated).toBe(false);
  });
  it("keeps the restored pane and its session when activation follows", async () => {
    main.initialize();
    await settle();
    const restored = main.deserializeVariablesPane();
    const initializedSession = main.getSession();
    main.activate();
    await settle();
    expect(main.getSession()).toBe(initializedSession);
    expect(restored.session).toBe(initializedSession);
    expect(main.deserializeVariablesPane()).toBe(restored);
  });
  it("wires a late kernel provider into the restored session and removes the tab on loss", async () => {
    main.initialize();
    await settle();
    const restored = main.deserializeVariablesPane();
    const initializedSession = main.getSession();
    main.activate();
    await settle();
    expect(
      await lumine.workspace.open(main.VARIABLES_URI, {
        searchAllPanes: true,
      }),
    ).toBe(restored);
    const kernel = fakeKernel();
    const provider = fakeProvider(kernel);
    const service = main.consumeJupyterKernel(provider);
    expect(main.getSession()).toBe(initializedSession);
    expect(restored.session).toBe(initializedSession);
    expect(initializedSession.provider).toBe(provider);
    expect(initializedSession.kernel).toBe(kernel);
    service.dispose();
    await settle();
    expect(provider.disposedSubscriptions).toBe(2);
    expect(restored.destroyed).not.toBe(true);
    expect(lumine.workspace.getPaneItems()).toContain(restored);
  });
  it("creates a new singleton after the restored pane is closed", async () => {
    main.initialize();
    await settle();
    const first = main.deserializeVariablesPane();
    first.destroy();
    await settle();
    expect(main.deserializeVariablesPane()).not.toBe(first);
  });
  it("destroys the restored component and session once on deactivation", async () => {
    main.initialize();
    await settle();
    const item = main.deserializeVariablesPane();
    const session = main.getSession();
    spyOn(item.component, "destroy").and.callThrough();
    await settle();
    spyOn(session, "destroy").and.callThrough();
    await settle();
    main.activate();
    await settle();
    main.deactivate();
    await settle();
    expect(item.component.destroy).toHaveBeenCalledTimes(1);
    expect(session.destroy).toHaveBeenCalledTimes(1);
  });
});
