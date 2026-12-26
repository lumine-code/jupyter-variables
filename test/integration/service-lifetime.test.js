const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { CompositeDisposable, Disposable } = require("lumine");
const { generationKernel, recordRequest, settle } = require("../helpers/request-fixture");

function kernel() {
  return generationKernel({
    language: "python",
    destroyed: false,
    requests: [],
    request(specification) {
      return recordRequest(this, specification);
    },
    onDidBecomeIdle: () => new Disposable(),
  });
}

function provider(source = null) {
  const changed = [];
  const removed = [];
  return {
    changed,
    removed,
    getActiveKernel: () => source,
    getRunningKernels: () => (source ? [source] : []),
    onDidChangeKernel(callback) {
      changed.push(callback);
      return new Disposable();
    },
    onDidRemoveKernel(callback) {
      removed.push(callback);
      return new Disposable();
    },
  };
}

function finish(request, name) {
  request.finish({
    outputs: [
      {
        output_type: "stream",
        name: "stdout",
        text: JSON.stringify([{ name, type: "int", repr: { text: "42" } }]),
      },
    ],
  });
}

describe("variable service edge lifetime", () => {
  let main, outputRenderer, leases;

  beforeEach(async () => {
    leases = new CompositeDisposable();
    window.attachToDOM(lumine.workspace.getElement());
    const pack = await lumine.packages.activatePackage("jupyter-variables");
    main = pack.mainModule;
    outputRenderer = require(path.join(pack.path, "lib/output-renderer"));
  });
  afterEach(async () => {
    leases.dispose();
    await lumine.packages.deactivatePackage("jupyter-variables");
  });

  function provide(name, service) {
    const lease = lumine.packages.serviceHub.provide(name, "1.0.0", service);
    leases.add(lease);
    return lease;
  }

  it("returns to the previous kernel without reviving stale namespace results", async () => {
    lumine.config.set("jupyter-variables.autoRefresh", false);
    const previousKernel = kernel();
    const previous = provider(previousKernel);
    const obsolete = provide("jupyter.kernel", previous);
    await settle();
    const pane = await lumine.workspace.open(main.VARIABLES_URI);
    const session = pane.session;
    const previousStore = session.storeFor();
    previousStore.fetchVariables();
    const previousRequest = previousKernel.requests.at(-1);
    const previousLease = provide("jupyter.kernel", previous);
    obsolete.dispose();
    await settle();
    assert.equal(session.storeFor(), previousStore);
    assert.equal(previous.changed.length, 1);
    assert.notEqual(previousRequest.disposed, true);

    const currentKernel = kernel();
    const current = provider(currentKernel);
    const currentLease = provide("jupyter.kernel", current);
    await settle();
    assert.equal(session.provider, current);
    assert.equal(previousStore.destroyed, true);
    assert.equal(previousRequest.disposed, true);

    const currentStore = session.storeFor();
    currentStore.fetchVariables();
    const currentRequest = currentKernel.requests.at(-1);
    finish(currentRequest, "late-result");
    currentLease.dispose();
    await settle();

    assert.equal(session.provider, previous);
    assert.equal(session.kernel, previousKernel);
    assert.equal(currentStore.destroyed, true);
    assert.equal(currentRequest.disposed, true);
    assert.deepEqual(currentStore.variables, []);
    const restoredStore = session.storeFor();
    assert.notEqual(restoredStore, previousStore);
    assert.deepEqual(restoredStore.variables, []);
    previous.changed[0](currentKernel);
    previous.removed[0](previousKernel);
    assert.equal(session.kernel, previousKernel);
    assert.equal(session.storeFor(), restoredStore);

    restoredStore.fetchVariables();
    finish(previousKernel.requests.at(-1), "restored");
    await window.conditionPromise(
      () => pane.element.querySelector(".variable-name")?.textContent === "restored",
    );

    previousLease.dispose();
    await window.conditionPromise(() =>
      pane.element.textContent.includes("Kernel service unavailable"),
    );
    assert.equal(session.provider, null);
    assert.equal(session.stores.size, 0);
    assert.equal(restoredStore.destroyed, true);
  });

  it("connects the previous kernel when the newest startup delivery is withdrawn before binding", async (t) => {
    t.mock.method(lumine.packages, "hasLoadedInitialPackages", () => true);
    t.mock.method(lumine.packages, "hasActivatedInitialPackages", () => false);
    const previous = provider(kernel());
    const retired = provider(kernel());
    provide("jupyter.kernel", previous);
    const newest = provide("jupyter.kernel", retired);
    newest.dispose();
    assert.equal(main.getSession().provider, null);

    await settle();
    assert.equal(main.getSession().provider, previous);
    assert.equal(previous.changed.length, 1);
    assert.equal(retired.changed.length, 0);
  });

  it("blocks callbacks and namespace requests as soon as the provider scope retires", async (t) => {
    lumine.config.set("jupyter-variables.autoRefresh", false);
    const previousKernel = kernel();
    const previous = provider(previousKernel);
    t.mock.method(previous, "getRunningKernels");
    provide("jupyter.kernel", previous);
    await settle();
    const retiredKernel = Object.assign(kernel(), { id: "retiring-kernel" });
    const retired = provider(retiredKernel);
    t.mock.method(retired, "getRunningKernels");
    const unexpected = kernel();
    const session = main.getSession();
    const listVariables = main
      .provideMcpTools()
      .find((tool) => tool.name === "ListJupyterVariables");
    const observed = {};
    let retiredStore;
    const hub = lumine.packages.serviceHub;
    leases.add(
      hub.consume(
        "spec.variable-kernel-cleanup",
        "^1.0.0",
        () =>
          new Disposable(() => {
            retired.changed[0](unexpected);
            observed.kernel = session.kernel;
            observed.store = session.storeFor();
            retiredStore.fetchVariables();
            observed.commandAvailable = lumine.commands.canDispatch(
              lumine.workspace.getElement(),
              "jupyter-variables:refresh",
            );
            observed.cached = listVariables.execute({ kernelId: retiredKernel.id }).status;
          }),
      ),
    );
    const publications = { registrations: new CompositeDisposable() };
    leases.add(publications.registrations);
    hub.provideForActivation("spec.variable-kernel-cleanup", { "1.0.0": {} }, publications);
    hub.provideForActivation("jupyter.kernel", { "1.0.0": retired }, publications);
    await settle();
    retiredStore = session.storeFor();

    publications.registrations.dispose();
    await settle();

    assert.equal(observed.kernel, retiredKernel);
    assert.equal(observed.store, null);
    assert.equal(observed.commandAvailable, false);
    assert.equal(observed.cached, "provider-unavailable");
    assert.equal(retired.getRunningKernels.mock.callCount(), 0);
    assert.equal(previous.getRunningKernels.mock.callCount(), 0);
    assert.deepEqual(retiredKernel.requests, []);
    assert.equal(retiredStore.destroyed, true);
    assert.equal(session.kernel, previousKernel);
  });

  it("safely disposes a provider edge after the package session has gone", async () => {
    const edge = main.consumeJupyterKernel(provider());
    await lumine.packages.deactivatePackage("jupyter-variables");

    assert.doesNotThrow(() => edge.dispose());
  });

  for (const withFallback of [true, false]) {
    const expected = withFallback ? "live:42" : "42";
    it(`shows ${expected} in the table during earlier output-provider cleanup`, async (t) => {
      lumine.config.set("jupyter-variables.autoRefresh", false);
      const source = kernel();
      provide("jupyter.kernel", provider(source));
      const fallback = withFallback ? { ansiNodes: (text) => `live:${text}` } : null;
      if (fallback) provide("jupyter.output", fallback);

      const pane = await lumine.workspace.open(main.VARIABLES_URI);
      const etch = require("@lumine-code/etch");
      const publications = { registrations: new CompositeDisposable() };
      leases.add(publications.registrations);
      const hub = lumine.packages.serviceHub;
      const text = () => pane.element.querySelector(".variable-value")?.textContent;
      const retiring = {
        ansiNodes: t.mock.fn((value) => `retiring:${value}`),
      };
      let duringCleanup;
      leases.add(
        hub.consume(
          "spec.before-variable-output",
          "1.0.0",
          () =>
            new Disposable(() => {
              etch.updateSync(pane.component);
              duringCleanup = text();
            }),
        ),
      );
      hub.provideForActivation("spec.before-variable-output", { "1.0.0": {} }, publications);
      hub.provideForActivation("jupyter.output", { "1.0.0": retiring }, publications);
      pane.session.storeFor().fetchVariables();
      finish(source.requests.at(-1), "answer");
      await window.conditionPromise(() => text() === "retiring:42");
      retiring.ansiNodes.mock.resetCalls();
      const announced = [];
      leases.add(outputRenderer.onDidChange(() => announced.push(outputRenderer.get())));

      publications.registrations.dispose();
      await window.conditionPromise(() => text() === expected);

      assert.equal(duringCleanup, expected);
      assert.equal(retiring.ansiNodes.mock.callCount(), 0);
      assert.deepEqual(announced, [fallback]);
    });
  }

  it("falls back to live output and navigation services with exact same-object retirement", (t) => {
    const previousOutput = {};
    const currentOutput = {};
    const outputs = [];
    leases.add(outputRenderer.onDidChange(() => outputs.push(outputRenderer.get())));
    const obsoleteOutput = provide("jupyter.output", previousOutput);
    const fallbackOutput = provide("jupyter.output", previousOutput);
    const latestOutput = provide("jupyter.output", currentOutput);
    obsoleteOutput.dispose();
    assert.equal(outputRenderer.get(), currentOutput);
    latestOutput.dispose();
    assert.equal(outputRenderer.get(), previousOutput);
    fallbackOutput.dispose();
    assert.deepEqual(outputs, [previousOutput, currentOutput, previousOutput, null]);

    const previousExplorer = { explore: t.mock.fn() };
    const currentExplorer = { explore: t.mock.fn() };
    const obsoleteExplorer = provide("jupyter.explorer", previousExplorer);
    const fallbackExplorer = provide("jupyter.explorer", previousExplorer);
    const latestExplorer = provide("jupyter.explorer", currentExplorer);
    const activeKernel = kernel();
    const session = main.getSession();
    obsoleteExplorer.dispose();
    session.explore(activeKernel, "answer");
    assert.deepEqual(
      currentExplorer.explore.mock.calls.map((call) => call.arguments),
      [[activeKernel, "answer"]],
    );
    assert.equal(previousExplorer.explore.mock.callCount(), 0);
    latestExplorer.dispose();
    session.explore(activeKernel, "answer");
    assert.deepEqual(
      previousExplorer.explore.mock.calls.map((call) => call.arguments),
      [[activeKernel, "answer"]],
    );
    fallbackExplorer.dispose();
    assert.equal(session.explorer, null);
    session.explore(activeKernel, "unavailable");
    assert.equal(previousExplorer.explore.mock.callCount(), 1);
    assert.equal(currentExplorer.explore.mock.callCount(), 1);
  });
});
