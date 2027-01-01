const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { recordRequest, settle } = require("../helpers/request-fixture");
const etch = require("@lumine-code/etch");
const VariablesSession = require("../../lib/variables-session");
const { VariablesStore, VARIABLES_CODE, previewCode } = require("../../lib/variables-store");
const VariablesPane = require("../../lib/variables-pane");

// This panel used to read a store hung off jupyter-repl's internal Kernel
// objects. It only ever sees a wrapper now, so the fake below offers exactly
// the surface `jupyter.kernel` documents and nothing else.

const flush = (component) => etch.updateSync(component);
function fakeKernel(language = "python") {
  return {
    displayName: "Python 3",
    language,
    destroyed: false,
    executed: [],
    idleCallbacks: [],
    request(specification) {
      return recordRequest(this, specification);
    },
    onDidBecomeIdle(callback) {
      this.idleCallbacks.push(callback);
      return {
        dispose: () => this.idleCallbacks.splice(this.idleCallbacks.indexOf(callback), 1),
      };
    },
    generation: 0,
    onDidChangeGeneration: () => ({
      dispose() {},
    }),
  };
}
function fakeProvider(kernel = null) {
  const listeners = {
    kernel: [],
    removed: [],
  };
  return {
    listeners,
    getActiveKernel: () => kernel,
    onDidChangeKernel(callback) {
      listeners.kernel.push(callback);
      return {
        dispose: () => {},
      };
    },
    onDidRemoveKernel(callback) {
      listeners.removed.push(callback);
      return {
        dispose: () => {},
      };
    },
  };
}
function variables(...names) {
  return names.map((name) => ({
    name,
    type: "int",
    repr: {
      text: "1",
    },
  }));
}
describe("variables store", () => {
  it("retains only the latest requested preview and drops it when the snapshot changes", async () => {
    const kernel = fakeKernel();
    kernel.requests = [];
    const store = new VariablesStore(kernel);
    store.setVariables(variables("left", "right"));
    const left = store.previewVariable("left");
    const right = store.previewVariable("right");
    assert.equal(kernel.requests[0].disposed, true);
    kernel.requests[1].finish({
      outputs: [
        { output_type: "stream", name: "stdout", text: JSON.stringify(variables("right")) },
      ],
    });
    await Promise.all([left, right]);
    assert.deepEqual(store.preview, { name: "right", loading: false, repr: { text: "1" } });
    store.setVariables(variables("left", "right"));
    assert.equal(store.preview, null);
    store.destroy();
  });

  it("filters a bounded namespace in the kernel without replacing the MCP cache", async (t) => {
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout"] });
    const kernel = fakeKernel();
    kernel.requests = [];
    const store = new VariablesStore(kernel);
    store.setVariables(variables("first"), true);
    store.setFilterText("later");
    assert.deepEqual(kernel.requests, []);
    clock.tick(150);
    assert.equal(kernel.requests[0].specification.priority, "background");
    kernel.requests[0].finish({
      outputs: [
        {
          output_type: "stream",
          name: "stdout",
          text: JSON.stringify({ variables: variables("later"), truncated: false }),
        },
      ],
    });
    await settle();
    assert.deepEqual(store.filteredVariables, variables("later"));
    assert.deepEqual(store.variables, variables("first"));
    store.destroy();
  });

  it("asks the kernel for its namespace", async () => {
    const kernel = fakeKernel();
    new VariablesStore(kernel).fetchVariables();
    await settle();
    assert.deepEqual(kernel.executed, [VARIABLES_CODE]);
  });
  it("shows nothing for a kernel that is not Python", async () => {
    const kernel = fakeKernel("julia");
    const store = new VariablesStore(kernel);
    store.setVariables(variables("df"));
    await settle();
    store.fetchVariables();
    await settle();
    assert.deepEqual(kernel.executed, []);
    assert.deepEqual(store.variables, []);
  });
  it("reads the names out of the kernel's stdout once the run completes", async () => {
    const kernel = fakeKernel();
    const store = new VariablesStore(kernel);
    store.fetchVariables();
    await settle();
    kernel.lastOnResults({
      output_type: "stream",
      name: "stdout",
      text: JSON.stringify(variables("df", "total")),
    });
    // Nothing is parsed until the kernel says it is done.
    await settle();
    assert.deepEqual(store.variables, []);
    await settle();
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.deepEqual(
      store.variables.map((v) => v.name),
      ["df", "total"],
    );
  });
  it("assembles stdout that arrives in chunks", async () => {
    // ipykernel flushes big payloads as several stream messages; parsing any
    // one of them alone would throw the whole namespace away.
    const kernel = fakeKernel();
    const store = new VariablesStore(kernel);
    store.fetchVariables();
    await settle();
    const text = JSON.stringify(variables("df", "total"));
    kernel.lastOnResults({
      output_type: "stream",
      name: "stdout",
      text: text.slice(0, 10),
    });
    await settle();
    kernel.lastOnResults({
      output_type: "stream",
      name: "stdout",
      text: text.slice(10),
    });
    await settle();
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.deepEqual(
      store.variables.map((v) => v.name),
      ["df", "total"],
    );
  });
  it("keeps what it had when the output does not parse", async () => {
    const kernel = fakeKernel();
    const store = new VariablesStore(kernel);
    store.setVariables(variables("df"));
    await settle();
    store.fetchVariables();
    await settle();
    kernel.lastOnResults({
      output_type: "stream",
      name: "stdout",
      text: "{ truncated",
    });
    await settle();
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    assert.deepEqual(
      store.variables.map((v) => v.name),
      ["df"],
    );
  });
  it("releases the latch when the kernel answers with an error", async () => {
    // What a restart or a dead process settles an outstanding fetch with;
    // Refresh must work again afterwards rather than stay latched forever.
    const kernel = fakeKernel();
    const store = new VariablesStore(kernel);
    store.fetchVariables();
    await settle();
    assert.equal(kernel.executed.length, 1);
    kernel.lastOnResults({
      output_type: "error",
      ename: "ExecutionAborted",
      evalue: "Kernel restarted",
      traceback: [],
    });
    await settle();
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    store.fetchVariables();
    await settle();
    assert.equal(kernel.executed.length, 2);
  });
  it("filters by name", async () => {
    const store = new VariablesStore(fakeKernel());
    store.setVariables(variables("total", "subtotal", "count"));
    await settle();
    store.setFilterText("tot");
    await settle();
    assert.deepEqual(
      store.filteredVariables.map((v) => v.name),
      ["total", "subtotal"],
    );
  });
  it("re-reads on every idle only while auto-refresh is on", async () => {
    const kernel = fakeKernel();
    const store = new VariablesStore(kernel);
    assert.equal(kernel.idleCallbacks.length, 0);
    store.toggleAutoRefresh();
    await settle();
    assert.equal(kernel.idleCallbacks.length, 1);
    assert.equal(kernel.executed.length, 1);

    // Complete the first fetch, as a real kernel would.
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    kernel.idleCallbacks[0]();
    await settle();
    assert.equal(kernel.executed.length, 2);
    store.toggleAutoRefresh();
    await settle();
    assert.equal(kernel.idleCallbacks.length, 0);
  });
  it("coalesces idle ticks during a scan into one trailing refresh", async () => {
    // The idle signal is kernel-wide, so a chatty client can tick faster than
    // the namespace dump returns. Only one fetch may be in flight.
    const kernel = fakeKernel();
    const store = new VariablesStore(kernel);
    store.toggleAutoRefresh();
    await settle();
    assert.equal(kernel.executed.length, 1);
    kernel.idleCallbacks[0]();
    await settle();
    assert.equal(kernel.executed.length, 1);
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    await Promise.resolve();
    assert.equal(kernel.executed.length, 2);
    kernel.idleCallbacks[0]();
    await settle();
    assert.equal(kernel.executed.length, 2);
    store.destroy();
    await settle();
  });
  it("assigns an edited value in the kernel", async () => {
    const kernel = fakeKernel();
    new VariablesStore(kernel).editVariable("total", "42");
    await settle();
    assert.deepEqual(kernel.executed, ['globals()["total"] = 42']);
  });
  it("refuses to edit through a kernel that is not Python", async (t) => {
    const kernel = fakeKernel("julia");
    t.mock.method(lumine.notifications, "addWarning", () => {});
    await settle();
    new VariablesStore(kernel).editVariable("total", "42");
    await settle();
    assert.deepEqual(kernel.executed, []);
    assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
  });
});
describe("variables session", () => {
  let session;
  beforeEach(() => {
    session = new VariablesSession();
  });
  afterEach(() => {
    session.destroy();
  });
  it("takes the active kernel from the provider it is given", async () => {
    const kernel = fakeKernel();
    session.setProvider(fakeProvider(kernel));
    await settle();
    assert.equal(session.kernel, kernel);
  });
  it("keeps one store per kernel", async () => {
    const first = fakeKernel();
    const second = fakeKernel();
    session.setProvider(fakeProvider(first));
    await settle();
    const store = session.storeFor();
    assert.equal(session.storeFor(), store);
    assert.notEqual(session.storeFor(second), store);
  });
  it("drops the store of a kernel that goes away", async () => {
    const kernel = fakeKernel();
    const provider = fakeProvider(kernel);
    session.setProvider(provider);
    await settle();
    session.setViewActive(true);
    await settle();
    session.storeFor().toggleAutoRefresh();
    await settle();
    assert.equal(kernel.idleCallbacks.length, 1);
    provider.listeners.removed[0](kernel);
    await settle();
    assert.equal(session.kernel, null);
    assert.equal(kernel.idleCallbacks.length, 0);
  });
  it("lets go of a replaced provider's subscriptions", async () => {
    let disposed = 0;
    const provider = {
      getActiveKernel: () => null,
      onDidChangeKernel: () => ({
        dispose: () => disposed++,
      }),
      onDidRemoveKernel: () => ({
        dispose: () => disposed++,
      }),
    };
    session.setProvider(provider);
    await settle();
    session.setProvider(null);
    await settle();
    assert.equal(disposed, 2);
  });
  it("pauses auto-refresh while no panel is open and resumes on reopen", async () => {
    const kernel = fakeKernel();
    session.setProvider(fakeProvider(kernel));
    await settle();
    session.setViewActive(true);
    await settle();
    const store = session.storeFor();
    store.toggleAutoRefresh();
    await settle();
    assert.equal(kernel.idleCallbacks.length, 1);
    kernel.lastOnResults({
      output_type: "status",
      execution_state: "idle",
    });
    await settle();
    const fetches = kernel.executed.length;
    session.setViewActive(false);
    await settle();
    assert.equal(kernel.idleCallbacks.length, 0);
    assert.equal(store.autoRefresh, true);
    session.setViewActive(true);
    await settle();
    assert.equal(kernel.idleCallbacks.length, 1);
    // One fresh fetch, so the reopened panel is current rather than stale.
    assert.equal(kernel.executed.length, fetches + 1);
    await settle();
  });
  it("says nothing to explore when jupyter-explorer is not installed", async () => {
    session.setProvider(fakeProvider(fakeKernel()));
    await settle();
    assert.doesNotThrow(() => session.explore(session.kernel, "df"));
  });
  it("hands a name to jupyter-explorer when it is", async () => {
    const explored = [];
    session.setExplorer({
      explore: (kernel, name) => explored.push(name),
    });
    await settle();
    session.setProvider(fakeProvider(fakeKernel()));
    await settle();
    session.explore(session.kernel, "df");
    await settle();
    assert.deepEqual(explored, ["df"]);
  });
});
describe("variables panel", () => {
  let component;
  let session;
  beforeEach(() => {
    session = new VariablesSession();
  });
  afterEach(() => {
    component?.destroy();
    component = null;
    session.destroy();
  });
  function render() {
    // Other suites can unload the package. Bind the view and its output
    // service from the same package lifetime.
    const Variables = require("../../lib/variables");
    component = new Variables({
      store: session,
    });
    flush(component);
    return component;
  }

  function preparePreview() {
    const kernel = fakeKernel();
    kernel.requests = [];
    session.setProvider(fakeProvider(kernel));
    session.setViewActive(true);
    const store = session.storeFor();
    const rows = [
      { name: "formula", type: "Math", repr: { text: "$literal$" }, previewable: true },
    ];
    store.setVariables(rows);
    render();
    async function show(latex) {
      component.element.querySelector(".variable-value button").click();
      kernel.requests.at(-1).finish({
        outputs: [
          {
            output_type: "stream",
            name: "stdout",
            text: JSON.stringify([{ name: "formula", repr: { latex } }]),
          },
        ],
      });
      await settle();
      flush(component);
      return component.refs.latex;
    }
    return { kernel, store, rows, show };
  }

  it("shows literal HTML while the output provider is absent and when it unloads", async (t) => {
    const renderer = require("../../lib/output-renderer");
    const source = "<p><b>Preview</b> &amp; text</p>";
    const { kernel } = preparePreview();
    component.element.querySelector(".variable-value button").click();
    kernel.requests.at(-1).finish({
      outputs: [
        {
          output_type: "stream",
          name: "stdout",
          text: JSON.stringify([{ name: "formula", repr: { html: source } }]),
        },
      ],
    });
    await settle();
    flush(component);
    const literal = () => {
      const pre = component.element.querySelector(".repr-html-source");
      assert.ok(pre, "HTML must have a literal fallback");
      assert.equal(pre.textContent, source);
      assert.equal(pre.childElementCount, 0);
      assert.equal(component.element.querySelector(".repr-html"), null);
    };
    literal();
    const sanitizeHtml = t.mock.fn(() => "<strong>Formatted preview</strong>");
    const service = { sanitizeHtml, ansiNodes: (text) => text };
    const provider = renderer.consume(service);
    t.after(() => provider.dispose());
    assert.ok(renderer.get() === service, "the current renderer did not acquire the service");
    flush(component);
    assert.ok(
      sanitizeHtml.mock.callCount() > 0,
      "the preview was not refreshed after service activation",
    );
    assert.equal(sanitizeHtml.mock.calls[0].arguments[0], source);
    assert.equal(
      component.element.querySelector(".repr-html strong")?.textContent,
      "Formatted preview",
    );
    provider.dispose();
    flush(component);
    literal();
    assert.equal(kernel.requests.length, 1);
  });

  it("typesets only the selected preview and preserves literal text around its equations", async (t) => {
    const convert = t.mock.method(lumine.tools.math, "renderLatexRuns");
    const { kernel, show } = preparePreview();
    assert.equal(convert.mock.callCount(), 0);
    assert.equal(kernel.requests.length, 0);
    const preview = await show("<b>Value</b> $x^2$ and $$y$$");
    await preview.ready;
    flush(component);
    assert.equal(kernel.requests.length, 1);
    assert.equal(convert.mock.callCount(), 1);
    const value = component.element.querySelector(".repr-latex");
    assert.ok(value.textContent.includes("<b>Value</b>"));
    assert.equal(value.querySelector("b"), null);
    assert.ok(value.querySelector(".lumine-math-inline svg"));
    assert.ok(value.querySelector(".lumine-math-display svg"));
    assert.equal(value.querySelector("[data-mjx-error]"), null);
    assert.equal(value.querySelector("[role=math]").getAttribute("aria-label"), "x^2");
    assert.equal(value.hasAttribute("aria-busy"), false);

    // Rebuilding a panel with an expanded row should issue one conversion.
    // The initial kernel subscription must not cancel the fresh mount.
    component.destroy();
    render();
    await component.refs.latex.ready;
    assert.equal(kernel.requests.length, 1);
    assert.equal(convert.mock.callCount(), 2);
    assert.ok(component.element.querySelector(".repr-latex svg"));
  });

  it("retires pending math on collapse, a fresh snapshot and hiding the panel", async (t) => {
    const calls = [];
    t.mock.method(lumine.tools.math, "renderLatexRuns", (_source, { signal }) => {
      const { promise, resolve } = Promise.withResolvers();
      calls.push({ signal, resolve });
      return promise;
    });
    const { kernel, store, rows, show } = preparePreview();
    for (const dismiss of [
      () => component.element.querySelector(".variable-value button").click(),
      () => store.setVariables(rows),
      () => {
        session.setViewActive(false);
        component.setVisible(false);
      },
    ]) {
      const preview = await show("$x$");
      const call = calls.at(-1);
      assert.equal(call.signal.aborted, false);
      dismiss();
      assert.equal(call.signal.aborted, true);
      call.resolve([{ kind: "text", text: "obsolete" }]);
      await preview.ready;
      assert.equal(preview.element.textContent, "$x$");
      if (component.visible) flush(component);
      else {
        session.setViewActive(true);
        component.setVisible(true);
      }
      assert.equal(component.element.querySelector(".repr-latex"), null);
      assert.ok(component.element.textContent.includes("$literal$"));
    }
    assert.equal(calls.length, 3);
    assert.equal(kernel.requests.length, 3);
  });

  it("retains the literal LaTeX source when conversion fails", async (t) => {
    t.mock.method(lumine.tools.math, "renderLatexRuns", async () => {
      throw new Error("Renderer unavailable");
    });
    const { show } = preparePreview();
    const preview = await show("<b>Value</b> $x$");
    await preview.ready;
    assert.equal(preview.element.textContent, "<b>Value</b> $x$");
    assert.equal(preview.element.childElementCount, 0);
    assert.equal(preview.element.hasAttribute("aria-busy"), false);
  });

  it("says so when no kernel is running", async () => {
    session.setProvider(fakeProvider(null));
    render();
    await settle();
    assert.ok(component.element.textContent.includes("No kernel running"));
  });
  it("says so for a kernel that is not Python", async () => {
    session.setProvider(fakeProvider(fakeKernel("julia")));
    await settle();
    render();
    await settle();
    assert.ok(component.element.textContent.includes("only works with Python kernels"));
  });
  it("lists what the kernel reported", async () => {
    session.setProvider(fakeProvider(fakeKernel()));
    await settle();
    render();
    await settle();
    session.storeFor().setVariables(variables("df", "total"));
    await settle();
    flush(component);
    await settle();
    const names = [...component.element.querySelectorAll(".variable-name")].map((cell) =>
      cell.textContent.trim(),
    );
    assert.deepEqual(names, ["df", "total"]);
  });
  it("offers a filter field", async () => {
    session.setProvider(fakeProvider(fakeKernel()));
    await settle();
    render();
    await settle();
    assert.ok(component.element.querySelector(".filter-editor lumine-text-editor"));
  });
  it("publishes the loading state while the first namespace request is pending", async (t) => {
    const kernel = fakeKernel();
    kernel.requests = [];
    session.setProvider(fakeProvider(kernel));
    render();
    const store = session.storeFor();
    const update = t.mock.method(store.emitter, "emit");

    store.fetchVariables();
    globalThis.assertCalledWith(update, "did-update");
    flush(component);
    assert.equal(
      component.element.querySelector(".dock-loading").textContent,
      "Loading variables…",
    );

    kernel.requests[0].finish({
      outputs: [
        { output_type: "stream", name: "stdout", text: JSON.stringify(variables("total")) },
      ],
    });
    await settle();
    flush(component);
    assert.equal(component.element.querySelector(".dock-loading"), null);
    assert.equal(component.element.querySelector(".variable-name").textContent, "total");
  });
  it("identifies a retained namespace after timeout and unlocks only the new result", async () => {
    const kernel = fakeKernel();
    kernel.requests = [];
    session.setProvider(fakeProvider(kernel));
    render();
    const store = session.storeFor();
    store.setVariables(variables("cached"));
    flush(component);
    const row = () => component.element.querySelector(".variable-row");
    const original = row();
    const filter = component.element.querySelector(".filter-editor lumine-text-editor");
    const opened = [];
    session.setExplorer({ explore: (owner, name) => opened.push([owner, name]) });
    const explore = () => row().querySelector(".variable-name-link").click();

    component.handleRefresh();
    assert.equal(component.element.getAttribute("aria-busy"), "true");
    assert.ok(row() === original);
    explore();
    assert.equal(opened.length, 0);
    kernel.requests[0].finish({ status: "timeout" });
    await globalThis.conditionPromise(() => Boolean(store.lastRefreshError));
    flush(component);
    assert.equal(component.element.getAttribute("aria-busy"), "false");
    assert.ok(row() === original);
    const error = component.element.querySelector(".variables-refresh-error");
    assert.match(error.textContent, /timeout/);
    assert.equal(error.getAttribute("role"), "status");
    assert.ok(row().closest("[inert]"));
    assert.equal(filter.closest("[inert]"), null);
    explore();
    row()
      .querySelector(".variable-value")
      .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    assert.equal(component.editingName, null);
    assert.equal(opened.length, 0);

    component.handleRefresh();
    kernel.requests[1].finish({
      outputs: [
        { output_type: "stream", name: "stdout", text: JSON.stringify(variables("replacement")) },
      ],
    });
    await globalThis.conditionPromise(() => !store.refreshing);
    flush(component);
    assert.equal(component.element.querySelector(".variables-refresh-error"), null);
    assert.ok(row().textContent.includes("replacement"));
    assert.equal(row().closest("[inert]"), null);
    explore();
    assert.equal(opened.length, 1);
    assert.ok(opened[0][0] === kernel);
    assert.equal(opened[0][1], "replacement");
  });
  it("cannot use stale row events on a new kernel or submit a draft from a previous generation", () => {
    const kernel = fakeKernel();
    session.setProvider(fakeProvider(kernel));
    render();
    const store = session.storeFor();
    const values = variables("shared");
    store.setVariables(values);
    flush(component);
    const link = component.element.querySelector(".variable-name-link");
    const opened = [];
    session.setExplorer({ explore: (owner, name) => opened.push([owner, name]) });
    component.startEditing(values[0]);
    component.editValue = "stale";
    kernel.generation++;
    component.submitEdit();
    assert.deepEqual(kernel.executed, []);
    component.stopEditing();
    store.fetchVariables();
    assert.equal(component.element.getAttribute("aria-busy"), "true");
    session.setProvider(fakeProvider(fakeKernel()));
    link.click();
    assert.equal(opened.length, 0);
    session.setProvider(null);
    flush(component);
    assert.equal(component.element.hasAttribute("aria-busy"), false);
  });
  it("keeps controls above distinct empty namespace and filter results", async () => {
    session.setProvider(fakeProvider(fakeKernel()));
    await settle();
    render();
    const store = session.storeFor();
    store.setVariables([]);
    flush(component);
    const message = () => component.element.querySelector(".variable-wrapper .panel-empty-state");
    assert.equal(message().textContent, "No variables to display.");
    assert.equal(message().contains(component.element.querySelector(".variables-controls")), false);
    assert.equal(message().contains(component.element.querySelector("thead")), false);

    store.setVariables(variables("total"));
    store.setFilterText("missing");
    flush(component);
    assert.equal(message().textContent, "No variables match the filter.");
    store.setFilterText("");
    flush(component);
    assert.equal(message(), null);
    assert.equal(component.element.querySelector(".variable-name").textContent.trim(), "total");
    store.setVariables([]);
    flush(component);
    assert.equal(message().textContent, "No variables to display.");
  });
  function attached(t, items = variables("total", "other"), width = 300) {
    const kernel = fakeKernel();
    session.setProvider(fakeProvider(kernel));
    const store = session.storeFor();
    store.setVariables(items);
    const style = lumine.themes.requireStylesheet(require.resolve("../../styles/main.css"));
    t.after(() => style.dispose());
    const panel = document.createElement("div");
    panel.className = "jupyter-variables";
    panel.style.cssText = "position:fixed;top:10px;left:10px;height:340px;width:" + width + "px";
    const view = render();
    panel.append(view.element);
    globalThis.attachToDOM(panel);
    flush(component);
    const port = component.element.querySelector(".variable-wrapper");
    const cells = () => [...component.element.querySelectorAll(".variable-value.editable")];
    const start = () => {
      cells()[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      flush(component);
      return port.querySelector("input.variable-editor");
    };
    return { kernel, store, port, cells, start };
  }

  it("focuses a double-clicked value and selects its literal without moving the list", async (t) => {
    const items = variables(...Array.from({ length: 80 }, (_, i) => "score_" + i));
    items[31].repr.text = "381.04";
    const { port, cells, kernel } = attached(t, items);
    assert.ok(port.clientHeight > 0 && port.scrollHeight > port.clientHeight * 2);
    const cell = cells()[31];
    port.scrollTop = cell.getBoundingClientRect().top - port.getBoundingClientRect().top - 105;
    const top = port.scrollTop;
    assert.ok(top > 0);
    cell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    flush(component);
    await new Promise(requestAnimationFrame);
    const input = port.querySelector("input.variable-editor");
    assert.ok(input && input === document.activeElement, "the new input must receive the next key");
    assert.equal(input.value, "381.04");
    assert.deepEqual([input.selectionStart, input.selectionEnd], [0, input.value.length]);
    assert.ok(Math.abs(port.scrollTop - top) <= 1, "editing moved the table");
    assert.equal(input.getAttribute("aria-label"), "Value of score_31");
    input.value = "94";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }),
    );
    assert.deepEqual(kernel.executed, []);
    assert.equal(component.editingName, "score_31");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    flush(component);
    assert.deepEqual(kernel.executed, []);
    assert.ok(!port.querySelector("input.variable-editor"));
  });

  it("never redirects a newer focus choice or a hidden edit to the value input", async (t) => {
    const { port, cells } = attached(t);
    const target = document.createElement("input");
    globalThis.attachToDOM(target);
    cells()[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    target.focus();
    flush(component);
    await new Promise(requestAnimationFrame);
    assert.ok(port.querySelector("input.variable-editor"));
    assert.ok(document.activeElement === target, "the later field must retain focus");
    component.stopEditing();
    flush(component);
    target.blur();
    cells()[1].dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    component.setVisible(false);
    flush(component);
    component.setVisible(true);
    await new Promise(requestAnimationFrame);
    assert.ok(!port.querySelector("input.variable-editor")?.matches(":focus"));
  });

  it("does not apply an old input, blur or Enter to a new edit", async (t) => {
    const { kernel, store, start } = attached(t);
    const former = start();
    component.startEditing(store.variables[1]);
    former.value = "99";
    former.dispatchEvent(new Event("input", { bubbles: true }));
    former.dispatchEvent(new FocusEvent("blur"));
    former.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(component.editingName, "other");
    assert.equal(component.editValue, "1");
    assert.deepEqual(kernel.executed, []);
    component.stopEditing();
    flush(component);
    const field = start();
    field.value = "100";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    field.dispatchEvent(new FocusEvent("blur"));
    await settle();
    assert.deepEqual(kernel.executed, ['globals()["total"] = 100']);
  });

  it("cannot recreate a variable removed from the current namespace by committing its draft", (t) => {
    const { kernel, store, start } = attached(t);
    const input = start();
    input.value = "9";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    store.setVariables(variables("other"));
    input.dispatchEvent(new FocusEvent("blur"));
    flush(component);
    assert.deepEqual(kernel.executed, []);
    assert.equal(component.editingName, null);
    store.setVariables(variables("total", "other"));
    flush(component);
    assert.ok(!component.element.querySelector("input.variable-editor"));
  });

  it("keeps a wide image and its named preview action inside a narrow value column", async (t) => {
    const item = { name: "chart", type: "Image", repr: { text: "thumbnail" }, previewable: true };
    const { kernel, port } = attached(t, [item], 264);
    kernel.requests = [];
    const row = port.querySelector(".variable-value");
    const trigger = row.querySelector("button");
    const picture = document.createElement("canvas");
    picture.width = 640;
    picture.height = 160;
    const source = picture.toDataURL("image/png").split(",")[1];
    trigger.click();
    assert.equal(kernel.requests.length, 1);
    kernel.requests[0].finish({
      outputs: [
        {
          output_type: "stream",
          name: "stdout",
          text: JSON.stringify([{ name: "chart", repr: { png: source } }]),
        },
      ],
    });
    await settle();
    flush(component);
    const image = row.querySelector("img.repr-image");
    assert.ok(image);
    await image.decode();
    assert.equal(image.naturalWidth, 640);
    const bounds = row.getBoundingClientRect();
    const box = image.getBoundingClientRect();
    assert.ok(bounds.width > 1 && bounds.width < 180);
    assert.ok(
      box.width > 1 && box.right <= bounds.right + 1,
      "the image extends beyond its column",
    );
    assert.ok(box.height <= 100);
    assert.ok(port.scrollWidth <= port.clientWidth + 1);
    const button = row.querySelector("button");
    assert.equal(button.getAttribute("aria-label"), "Hide preview of chart");
    assert.equal(button.title, "Hide preview of chart");
    assert.ok(button.getBoundingClientRect().top >= box.bottom + 2);
    assert.ok(button.getBoundingClientRect().right <= bounds.right + 1);
    assert.ok(button.scrollWidth <= button.clientWidth + 1);
    button.click();
    flush(component);
    assert.ok(!row.querySelector("img"), "hidden image is still attached");
    assert.equal(row.querySelector("button").getAttribute("aria-label"), "Preview chart");
    assert.equal(row.querySelector("button").title, "Preview chart");
    assert.equal(kernel.requests.length, 1);
  });

  it("keeps a long name, type, value and input reachable in a narrow pane", (t) => {
    const [item] = variables("identifier_".repeat(12));
    item.type = "LongType".repeat(8);
    item.repr.text = "x".repeat(140);
    item.previewable = true;
    const { port, start } = attached(t, [item], 264);
    const fits = () => {
      assert.ok(port.clientWidth > 150);
      const edge = port.getBoundingClientRect().right;
      assert.ok(port.scrollWidth <= port.clientWidth + 1, "the wrapper clips part of the table");
      for (const field of port.querySelectorAll("td, th, input, button")) {
        const bounds = field.getBoundingClientRect();
        assert.ok(bounds.width > 1 && bounds.right <= edge + 1, field.localName + " is clipped");
      }
    };
    fits();
    assert.ok(start());
    fits();
  });

  it("keeps a bounded set of summaries across edits, filters, and a distant scroll", async (t) => {
    const incoming = () => variables(...Array.from({ length: 1000 }, (_, i) => "price_" + i));
    const { store, port, start } = attached(t, incoming());
    const rows = () => [...port.querySelectorAll(".variable-row")];
    const byName = (name) =>
      rows().find((row) => row.querySelector(".variable-name").textContent === name);
    const wait = async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    };
    await wait();
    assert.ok(rows().length > 4 && rows().length < 150, "the whole namespace was mounted");
    assert.equal(port.querySelector("table").getAttribute("aria-rowcount"), "1001");
    assert.equal(byName("price_0").getAttribute("aria-rowindex"), "2");
    const renderValue = t.mock.method(component, "renderValueCell");
    const prior = rows().slice(0, 4);
    const next = incoming();
    next[0].repr.text = "updated";
    next[1].type = "changed type";
    next[2].previewable = true;
    store.setVariables(next);
    flush(component);
    assert.equal(renderValue.mock.callCount(), 3);
    assert.ok(
      prior.every((entry, i) => entry === rows()[i]),
      "refresh moved or rebuilt stable rows",
    );
    assert.ok(rows()[0].textContent.includes("updated"));
    assert.ok(rows()[1].textContent.includes("changed type"));
    assert.ok(rows()[2].querySelector("button"));
    renderValue.mock.resetCalls();
    next[0].repr.text = "live value";
    store.setVariables(next);
    flush(component);
    assert.equal(renderValue.mock.callCount(), 1);
    const field = start();
    assert.equal(field.value, "live value");
    port.scrollTop = port.scrollHeight;
    port.dispatchEvent(new Event("scroll"));
    await wait();
    assert.ok(byName("price_999"));
    assert.ok(
      field.isConnected && field === document.activeElement,
      "a distant scroll lost the active edit",
    );
    assert.ok(rows().length < 150);
    component.stopEditing();
    flush(component);
    store.setFilterText("price_8");
    flush(component);
    await wait();
    assert.equal(rows().length, 111);
    store.setFilterText("");
    flush(component);
    await wait();
    assert.ok(rows().length < 150);
    port.scrollTop = 0;
    port.dispatchEvent(new Event("scroll"));
    await wait();
    assert.ok(byName("price_0"));
    assert.equal(port.querySelectorAll("input.variable-editor").length, 0);
    const old = rows()[0];
    store.kernel.generation++;
    store.setVariables(incoming());
    flush(component);
    assert.ok(!old.isConnected, "an old kernel row survived replacement");
  });

  it("tabs through preview buttons across the unmounted rows in both directions", async (t) => {
    const data = variables(...Array.from({ length: 1000 }, (_, i) => "v_" + i));
    for (const i of [1, 401, 923]) data[i].previewable = true;
    const { port } = attached(t, data);
    const interrupt = t.mock.method(lumine.scrollbars, "interrupt");
    const button = (index) => port.querySelector('tr[aria-rowindex="' + (index + 2) + '"] button');
    await new Promise(requestAnimationFrame);
    button(1).focus();
    for (const [prior, next] of [
      [1, 401],
      [401, 923],
      [923, 401],
      [401, 1],
    ]) {
      const ev = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: next < prior,
        bubbles: true,
        cancelable: true,
      });
      interrupt.mock.resetCalls();
      button(prior).dispatchEvent(ev);
      assert.ok(
        interrupt.mock.calls.some((call) => call.arguments[0] === port),
        "Tab must halt wheel inertia before revealing the next preview",
      );
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const current = button(next);
      assert.ok(
        current && current === document.activeElement,
        "preview " + next + " has keyboard focus",
      );
      const box = current.getBoundingClientRect();
      assert.ok(box.top >= port.querySelector("thead").getBoundingClientRect().bottom - 1);
      assert.ok(box.bottom <= port.getBoundingClientRect().bottom + 1);
    }
  });

  it("keeps the active value through a namespace expansion and rejects old preview clicks", async (t) => {
    const incoming = (count) => variables(...Array.from({ length: count }, (_, i) => "price_" + i));
    const data = incoming(60);
    data[2].previewable = true;
    const { store, port, start, kernel } = attached(t, data);
    kernel.requests = [];
    const preview = port.querySelector("button");
    const link = port.querySelector(".variable-name-link");
    const opened = [];
    session.setExplorer({ explore: (owner, name) => opened.push(name) });
    const input = start();
    input.value = "7";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(1, 1);
    const fresh = incoming(1000);
    fresh[2].previewable = true;
    store.setVariables(fresh);
    flush(component);
    assert.ok(
      input === document.activeElement && input === port.querySelector(".variable-editor"),
      "refresh replaced a live input",
    );
    assert.equal(input.value, "7");
    assert.equal(input.selectionEnd, 1);
    assert.ok(port.querySelectorAll(".variable-row").length < 150);
    kernel.generation++;
    preview.click();
    link.click();
    assert.deepEqual(opened, []);
    assert.equal(kernel.requests.length, 0);
    store.setVariables(fresh);
    flush(component);
    assert.ok(!input.isConnected && !preview.isConnected);
    assert.deepEqual(kernel.executed, []);
    preview.click();
    link.click();
    assert.deepEqual(opened, []);
    assert.equal(kernel.requests.length, 0);
    port.querySelector(".variable-name-link").click();
    assert.deepEqual(opened, ["price_0"]);
  });

  it("keeps preview ownership across distant scrolls and aborts math before replacing a hidden view", async (t) => {
    const data = variables(...Array.from({ length: 1000 }, (_, i) => "v_" + i));
    data[2].previewable = true;
    data[1].previewable = data[999].previewable = true;
    const { store, port, kernel } = attached(t, data);
    const calls = [];
    t.mock.method(lumine.tools.math, "renderLatexRuns", (_s, { signal }) => {
      const { promise, resolve } = Promise.withResolvers();
      calls.push({ signal, resolve });
      return promise;
    });
    kernel.requests = [];
    port.querySelectorAll("button")[1].click();
    assert.equal(kernel.requests.length, 1);
    kernel.requests[0].finish({
      outputs: [
        {
          output_type: "stream",
          name: "stdout",
          text: JSON.stringify([{ name: "v_2", repr: { latex: "$x$" } }]),
        },
      ],
    });
    await settle();
    flush(component);
    assert.equal(calls.length, 1);
    const latex = component.refs.latex;
    assert.ok(latex && port.contains(latex.element));
    port.scrollTop = port.scrollHeight;
    port.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
    assert.ok(port.contains(latex.element), "scrolling retired a pending preview");
    assert.equal(calls[0].signal.aborted, false);
    const last = port.querySelector('.variable-row[aria-rowindex="1001"]');
    assert.ok(last && last.isConnected);
    component.setVisible(false);
    assert.equal(calls[0].signal.aborted, true);
    const changes = t.mock.method(component, "renderRow");
    port.scrollTop = 0;
    port.dispatchEvent(new Event("scroll"));
    store.setVariables(variables("other"));
    await new Promise(requestAnimationFrame);
    assert.equal(changes.mock.callCount(), 0);
    calls[0].resolve([{ kind: "text", text: "old" }]);
    await latex.ready;
    assert.equal(latex.element.textContent, "$x$");
    component.setVisible(true);
    assert.ok(!port.contains(latex.element));
    assert.deepEqual(
      [...port.querySelectorAll(".variable-name")].map((el) => el.textContent),
      ["other"],
    );
    assert.equal(port.scrollTop, 0);
  });

  it("keeps a distant input in a long named row inside the scrollable dock", async (t) => {
    const data = variables(...Array.from({ length: 1000 }, (_, i) => "item" + i));
    const last = data.at(-1);
    last.name = "long_ident_".repeat(12);
    last.repr.text = "large_variable_value_".repeat(9);
    last.type = "LongType".repeat(8);
    const { port } = attached(t, data, 264);
    await new Promise(requestAnimationFrame);
    port.scrollTop = port.scrollHeight;
    port.dispatchEvent(new Event("scroll"));
    for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    const row = port.querySelector('.variable-row[aria-rowindex="1001"]');
    assert.ok(row);
    assert.ok(port.scrollWidth <= port.clientWidth + 1);
    port.scrollTop = port.scrollHeight;
    const edge = port.getBoundingClientRect();
    assert.ok(
      row.getBoundingClientRect().bottom <= edge.bottom + 1,
      "the last value stays reachable",
    );
    row
      .querySelector(".variable-value")
      .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    flush(component);
    const field = port.querySelector("input.variable-editor");
    assert.ok(field && field === document.activeElement, "distant field must take focus");
    assert.ok(field.getBoundingClientRect().right <= edge.right + 1);
    assert.ok(port.scrollWidth <= port.clientWidth + 1);
  });

  it("assigns an edit only when the value actually changed", async () => {
    // A repr is rarely valid Python — a summary line never is — so blurring
    // an untouched field must not execute `name = <repr>` in the kernel.
    const kernel = fakeKernel();
    session.setProvider(fakeProvider(kernel));
    await settle();
    render();
    await settle();
    const variable = {
      name: "total",
      type: "int",
      repr: {
        text: "42",
      },
    };
    session.storeFor().setVariables([variable]);
    await settle();
    flush(component);
    await settle();
    component.startEditing(variable);
    await settle();
    component.submitEdit();
    await settle();
    assert.deepEqual(kernel.executed, []);
    component.startEditing(variable);
    await settle();
    component.editValue = "43";
    component.submitEdit();
    await settle();
    assert.deepEqual(kernel.executed, ['globals()["total"] = 43']);
  });

  it("does not commit a blurred draft while hidden or after the kernel retires", () => {
    const kernel = fakeKernel();
    session.setProvider(fakeProvider(kernel));
    render();
    const rows = variables("total");
    session.storeFor().setVariables(rows);
    flush(component);
    component.startEditing(rows[0]);
    component.editValue = "stale";
    component.setVisible(false);
    component.submitEdit();
    component.setVisible(true);
    kernel.destroyed = true;
    Object.defineProperty(kernel, "generation", {
      get: () => assert.fail("Cannot read a retired kernel"),
    });
    component.submitEdit();
    assert.deepEqual(kernel.executed, []);
  });
});

// The Python side is what actually guards the kernel; exercise it against a
// real interpreter where one is available.
const { execFileSync } = require("child_process");
function findPython() {
  // Live interpreter tests are explicitly enabled in disposable integration CI.
  if (process.env.LUMINE_TEST_LIVE_PYTHON !== "true") return null;
  const candidates = process.env.LUMINE_TEST_PYTHON
    ? [process.env.LUMINE_TEST_PYTHON]
    : ["python3", "python"];
  for (const candidate of candidates) {
    try {
      const version = execFileSync(candidate, ["--version"], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 10000,
      });
      if (/Python 3/.test(version)) {
        return candidate;
      }
    } catch {
      // Not this one; try the next.
    }
  }
  throw new Error("Live Python integration was enabled, but Python 3 is unavailable.");
}
const python = findPython();
describe("the namespace dump", { skip: !python && "Live Python validation is disabled" }, () => {
  it("bounds the whole snapshot by row count and encoded size", () => {
    const harness = `
import io, json, contextlib
code = ${JSON.stringify(VARIABLES_CODE)}
def scan(prefix, value):
    ns = {"__builtins__": __builtins__, **{f"{prefix}{i}": value for i in range(1200)}}
    output = io.StringIO()
    with contextlib.redirect_stdout(output):
        exec(code, ns)
    raw = output.getvalue()
    snapshot = json.loads(raw)
    return dict(count=len(snapshot["variables"]), size=len(raw.encode("utf-8")), truncated=snapshot["truncated"])
print(json.dumps([scan("short", 0), scan("x" * 100, "é" * 200)]))
`;
    const [rowLimited, sizeLimited] = JSON.parse(
      execFileSync(python, ["-c", harness], { windowsHide: true, encoding: "utf8", timeout: 5000 }),
    );
    assert.equal(rowLimited.count, 1000);
    assert.equal(rowLimited.truncated, true);
    assert.ok(sizeLimited.count < 1000);
    assert.ok(sizeLimited.size <= 256 * 1024);
    assert.equal(sizeLimited.truncated, true);
  });

  it("evaluates a custom rich display only for the selected preview and caps its payload", async () => {
    const harness = `
import io, json, contextlib
class BigHTML:
    calls = 0
    def _repr_html_(self):
        self.calls += 1
        return "<div>" + "x" * 1000000 + "</div>"
    def __repr__(self):
        return "BigHTML(summary)"
value = BigHTML()
ns = {"__name__": "__main__", "__builtins__": __builtins__, "value": value}
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    exec(${JSON.stringify(VARIABLES_CODE)}, ns)
summary = json.loads(buf.getvalue())
calls_before_preview = value.calls
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    exec(${JSON.stringify(previewCode("value"))}, ns)
print(json.dumps({"summary": summary, "before": calls_before_preview, "after": value.calls,
                  "preview": json.loads(buf.getvalue())[0]}))
`;
    const result = JSON.parse(
      execFileSync(python, ["-c", harness], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 30000,
      }),
    );
    assert.deepEqual(result.summary.variables[0].repr, { text: "<BigHTML>" });
    assert.equal(result.before, 0);
    assert.equal(result.after, 1);
    assert.equal(result.preview.repr.html, undefined);
    assert.equal(result.preview.repr.text, "BigHTML(summary)");
  });
  it("requests a bounded LaTeX display only when the selected value needs one", () => {
    const harness = `
import contextlib, io, json
class Formula:
    def __init__(self, result):
        self.calls = 0
        self.result = result
    def _repr_latex_(self):
        self.calls += 1
        if self.result is None:
            raise ValueError("unavailable")
        return self.result
    def __repr__(self):
        return "fallback"
class Markdown(Formula):
    def _repr_markdown_(self):
        return "See $x$."
class Large(list):
    calls = 0
    def _repr_latex_(self):
        self.calls += 1
        return "$large$"
other = Formula("$other$")
def show(value):
    ns = {"__builtins__": __builtins__, "value": value, "other": other}
    with contextlib.redirect_stdout(io.StringIO()):
        exec(${JSON.stringify(VARIABLES_CODE)}, ns)
    with contextlib.redirect_stdout(io.StringIO()) as buf:
        exec(${JSON.stringify(previewCode("value"))}, ns)
    return [getattr(value, "calls", 0), json.loads(buf.getvalue())[0]["repr"]]
cases = [Formula("$x$"), Formula(("$$y$$", {"width": 1})), Formula("x" * 10001),
         Formula(None), Formula(123), Markdown("$ignored$"), Large(range(1001))]
print(json.dumps([[show(value) for value in cases], other.calls]))
`;
    const [cases, otherCalls] = JSON.parse(
      execFileSync(python, ["-c", harness], { windowsHide: true, encoding: "utf8", timeout: 5000 }),
    );
    assert.equal(otherCalls, 0);
    assert.deepEqual(cases, [
      [1, { latex: "$x$" }],
      [1, { latex: "$$y$$" }],
      [1, { text: "fallback" }],
      [1, { text: "fallback" }],
      [1, { text: "fallback" }],
      [0, { markdown: "See $x$." }],
      [0, { text: "Large(length=1,001)" }],
    ]);
  });
  it("reads a namespace without disturbing it", async () => {
    const harness = `
import io, json, contextlib
ns = {"__name__": "__main__", "__builtins__": __builtins__}
exec("import math", ns)
ns["big"] = list(range(5000))
ns["small"] = 42
code = ${JSON.stringify(VARIABLES_CODE)}
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    exec(code, ns)
rows = json.loads(buf.getvalue())["variables"]
print(json.dumps({
    "names": sorted(r["name"] for r in rows),
    "big": next(r for r in rows if r["name"] == "big")["repr"]["text"],
    "leaked": sorted(k for k in ns if k in ("json", "base64", "types", "StringIO")),
}))
`;
    const output = execFileSync(python, ["-c", harness], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 30000,
    });
    const result = JSON.parse(output);

    // `math` — a module — is skipped; the big list is summarised, not
    // materialised; and the walk's own imports never reach the namespace.
    assert.deepEqual(result.names, ["big", "small"]);
    await settle();
    assert.equal(result.big, "list(length=5,000)");
    assert.deepEqual(result.leaked, []);
  });
});
describe("variables pane teardown", () => {
  it("pauses kernel reads and table updates for a hidden or covered dock tab", async (t) => {
    const workspace = lumine.workspace;
    globalThis.attachToDOM(workspace.getElement());
    lumine.config.set("jupyter-variables.autoRefresh", true);
    const kernel = fakeKernel();
    kernel.requests = [];
    const session = new VariablesSession();
    session.setProvider(fakeProvider(kernel));
    const item = new VariablesPane(session);
    t.after(() => {
      item.destroy();
      session.destroy();
    });
    const store = session.storeFor();
    assert.equal(kernel.idleCallbacks.length, 0);
    assert.equal(kernel.requests.length, 0);
    workspace.showDockItem(item);
    await item.component.update();
    assert.equal(kernel.idleCallbacks.length, 1);
    assert.equal(kernel.requests.length, 1);
    const pane = workspace.paneForItem(item);
    pane.activateItem({
      element: document.createElement("div"),
      getTitle: () => "Other",
      getAllowedLocations: () => ["right"],
    });
    assert.equal(kernel.idleCallbacks.length, 0);
    assert.ok(kernel.requests[0].disposed);
    const render = t.mock.method(item.component, "render");
    store.setVariables(variables("one"));
    store.setVariables(variables("two"));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(render.mock.callCount(), 0);
    workspace.showDockItem(item);
    assert.equal(kernel.requests.length, 2);
    assert.equal(kernel.idleCallbacks.length, 1);
    assert.equal(item.element.querySelector(".variable-name").textContent, "two");
    workspace.getRightDock().hide();
    assert.equal(kernel.idleCallbacks.length, 0);
    assert.ok(kernel.requests[1].disposed);
    workspace.getRightDock().show();
    assert.equal(kernel.requests.length, 3);
    item.destroy();
    assert.equal(kernel.idleCallbacks.length, 0);
    assert.ok(kernel.requests[2].disposed);
  });

  // A pane drops an item only when the item tells it so; losing the kernel
  // service destroys the item directly rather than through `pane.destroyItem`.
  it("leaves no tab behind when destroyed directly", async () => {
    const item = new VariablesPane(new VariablesSession());
    const pane = lumine.workspace.getRightDock().getActivePane();
    pane.addItem(item);
    await settle();
    assert.ok(pane.getItems().includes(item));
    item.destroy();
    await settle();
    assert.ok(!pane.getItems().includes(item));
  });
  it("survives being destroyed twice", async () => {
    const item = new VariablesPane(new VariablesSession());
    item.destroy();
    await settle();
    assert.doesNotThrow(() => item.destroy());
  });
});
