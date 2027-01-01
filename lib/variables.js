const InputBudget = require("./input-budget");
const VariableRows = require("./variable-rows");
const etch = require("@lumine-code/etch");
const { dom } = etch;
const { CompositeDisposable } = require("lumine");
const outputRenderer = require("./output-renderer");

// Coloured spans through jupyter-repl's ANSI renderer; plain text without it.
function ansiNodes(text) {
  const service = outputRenderer.get();
  if (service) {
    return service.ansiNodes(text);
  }
  // Strip the colour escapes rather than show them. Built at runtime because
  // a control character in a regex literal is a lint error.
  const escapes = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");
  return String(text ?? "").replace(escapes, "");
}

// Only the expanded row owns a conversion. Keep its macros isolated from
// the REPL and avoid re-rendering the entire table when the worker replies.
class LatexPreview {
  constructor(props) {
    etch.initialize(this);
    this.update(props);
  }

  render() {
    return dom("div", { className: "repr-latex" });
  }

  update({ preview }) {
    if (preview === this.preview && !this.controller.signal.aborted) return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.preview = preview;
    this.ready = this.typeset(preview.repr.latex, this.controller.signal);
  }

  async typeset(source, signal) {
    const element = this.element;
    element.textContent = source;
    element.setAttribute("aria-busy", "true");
    try {
      const math = lumine.tools.math;
      const runs = await math.renderLatexRuns(source, { signal });
      if (signal.aborted) return;
      const document = element.ownerDocument;
      const fragment = document.createDocumentFragment();
      for (const run of runs) fragment.append(math.createElement(run, { document }));
      element.replaceChildren(fragment);
    } catch {
      // The literal source remains readable if typesetting is unavailable.
    } finally {
      if (!signal.aborted) element.removeAttribute("aria-busy");
    }
  }

  cancel() {
    this.controller.abort();
  }

  destroy() {
    this.cancel();
    return etch.destroySync(this);
  }
}

/** A variable's value, in whichever representation the kernel supplied. */
function renderRepr(summary, preview) {
  const repr = preview?.repr ?? summary;
  if (!repr) return null;

  if (repr.markdown) {
    // Rendered markdown through jupyter-repl's machinery; the raw source is
    // all there is to show without it.
    const service = outputRenderer.get();
    const rendered = service?.renderRichMedia(
      { "text/markdown": repr.markdown },
      {},
      service.pickRenderers(["text/markdown"]),
    );
    return dom("div", { className: "repr-markdown" }, rendered ?? repr.markdown);
  }
  if (typeof repr.html === "string" && repr.html) {
    // The provider can be unloaded while the preview is open. Only it
    // can supply HTML for insertion. Preserve the literal source otherwise.
    const html = outputRenderer.get()?.sanitizeHtml?.(repr.html);
    if (typeof html === "string") return dom("div", { className: "repr-html", innerHTML: html });
    return dom("pre", { className: "repr-html-source" }, repr.html);
  }
  if (preview?.repr && typeof repr.latex === "string" && repr.latex) {
    return dom(LatexPreview, { ref: "latex", preview: preview });
  }
  if (repr.png) {
    return dom("img", {
      src: `data:image/png;base64,${repr.png}`,
      alt: "Variable representation",
      className: "repr-image",
    });
  }
  if (repr.jpeg) {
    return dom("img", {
      src: `data:image/jpeg;base64,${repr.jpeg}`,
      alt: "Variable representation",
      className: "repr-image",
    });
  }
  if (repr.pretty) {
    return ansiNodes(repr.pretty);
  }
  if (repr.text) {
    return ansiNodes(repr.text);
  }

  return null;
}

/** The filter field, a real mini editor so it behaves like every other one. */
class FilterEditor {
  constructor(props) {
    this.props = props;
    etch.initialize(this);

    this.editor = lumine.workspace.buildTextEditor({
      mini: true,
      placeholderText: "Filter by name...",
    });
    // Expose the field to features that observe editor surfaces in package UI.
    const registry = lumine.textEditors.add(this.editor, { role: "input" });
    if (this.props.value) {
      this.editor.setText(this.props.value);
    }
    this.element.appendChild(this.editor.element);
    this.budget = new InputBudget(this.editor, this.element, { limit: 4096, label: "Filter" });

    this.disposables = new CompositeDisposable(
      registry,
      this.editor.getBuffer().onDidChangeText(() => {
        // Programmatic setText in update() must not echo back into the store:
        // the emit would re-enter the parent's patch that is applying the very
        // change being echoed.
        if (this._settingText) return;
        this.budget.validate();
        this.props.onChange(this.editor.getBuffer().getTextSnapshot());
      }),
      lumine.commands.add(this.editor.element, {
        "core:confirm": () => {
          if (this.budget.validate())
            this.props.onChange(this.editor.getBuffer().getTextSnapshot());
        },
        "core:cancel": () => {
          this.editor.setText("");
          this.props.onChange("");
        },
      }),
    );
  }

  render() {
    return dom("div", { className: "filter-editor" });
  }

  update(props) {
    this.props = props;
    this._settingText = true;
    try {
      this.budget.sync(props.value);
    } finally {
      this._settingText = false;
    }
    return etch.update(this);
  }

  destroy() {
    this.disposables.dispose();
    this.budget?.dispose();
    this.editor?.destroy();
    return etch.destroySync(this);
  }
}

/** The current Python kernel's user namespace, as an editable table. */
class Variables {
  constructor({ store }) {
    this.store = store;
    this.visible = true;
    this.destroyed = false;
    // The name being edited, if any: only one cell is editable at a time.
    this.editing = null;
    this.editValue = "";
    this.variablesSubscription = null;

    etch.initialize(this);

    this.disposables = new CompositeDisposable(
      this.store.onDidChangeCurrentKernel(() => this.watchCurrentKernel()),
      // jupyter-repl can activate after this panel is on screen and deactivate
      // under it; the values re-render richer or plainer on both edges.
      outputRenderer.onDidChange(() => this.update()),
    );

    this.watchCurrentKernel();
  }

  get variableStore() {
    return this.store.storeFor();
  }

  // Variables belong to a kernel, so the subscription moves with the store's.
  watchCurrentKernel() {
    this.variablesSubscription?.dispose();
    const variableStore = this.variableStore;
    const mounted = this.refs.latex;
    if (mounted && mounted.preview !== variableStore?.preview) mounted.cancel();
    this.variablesSubscription = variableStore
      ? variableStore.onDidUpdate((change) => {
          const latex = this.refs.latex;
          if (latex && latex.preview !== variableStore.preview) latex.cancel();
          // A refresh of a populated table needs no second render of up
          // to 1000 rows. The new snapshot unlocks it after the DOM patch.
          if (change?.refreshStarted && this.visible) this.syncRefresh(variableStore);
          else this.update();
        })
      : null;
    this.editing = null;
    this.update();
  }

  setVisible(visible) {
    if (this.destroyed || visible === this.visible) return;
    this.visible = visible;
    if (!visible) {
      this.rowsView?.viewport.pauseObservation();
      if (this.editing) this.editing.request = null;
      // Hiding cancels pending requests, including first-load placeholders.
      this.refs.latex?.cancel();
      if (this.refs.preview || this.element.getAttribute("aria-busy") === "true")
        this.needsRender = true;
      return;
    }
    if (this.needsRender) {
      this.needsRender = false;
      etch.updateSync(this);
    } else this.writeAfterUpdate();
  }

  writeAfterUpdate() {
    if (this.destroyed) return;
    const pending = this.pendingRows;
    if (this.rowsView && (!pending || !this.rowsView.matches(this.refs.rows, pending.owner))) {
      this.rowsView.dispose();
      this.rowsView = null;
      this.refs.latex = this.refs.preview = this.refs.editInput = null;
    }
    if (pending && this.refs.rows && this.visible) {
      const { owner, data } = pending;
      if (
        owner !== this.variableStore ||
        owner.destroyed ||
        !owner.kernel ||
        owner.kernel.destroyed ||
        owner.kernel.generation !== pending.generation
      )
        return;
      const rows = (this.rowsView ??= new VariableRows(
        this,
        owner,
        this.refs.port,
        this.refs.rows,
      ));
      rows.update(data);
      const preview = rows.refsFor(owner.preview?.name);
      this.refs.latex = preview?.latex;
      this.refs.preview = preview?.preview;
      this.refs.editInput = rows.refsFor(this.editingName)?.editInput;
    }
    if (this.refs.table) this.syncRefresh(this.variableStore);
    else this.element.removeAttribute("aria-busy");

    // The value becomes an input in this patch. Focus it once, without
    // taking focus back from a control chosen while the patch was queued.
    const edit = this.editing;
    if (!edit?.request) return;
    const { document, previous } = edit.request;
    edit.request = null;
    const input = this.refs.editInput;
    if (
      !this.currentRows(edit.owner) ||
      !input?.isConnected ||
      input.ownerDocument !== document ||
      document.activeElement !== previous
    )
      return;
    input.focus({ preventScroll: true });
    if (this.editing === edit && document.activeElement === input) input.select();
  }

  get editingName() {
    return this.editing?.name ?? null;
  }

  syncRefresh(store) {
    if (!store || this.destroyed) return;
    const pending = store.refreshing || store.filtering;
    this.element.setAttribute("aria-busy", String(pending));
    if (this.refs.table) {
      // Avoid blurring a live input and submitting its draft from a
      // background refresh. Submission has its own ownership guard.
      this.refs.table.inert = Boolean(store.lastRefreshError || (pending && !this.editingName));
    }
  }

  currentVariable(owner, name, event) {
    // Removed cells can still dispatch a click. Reject retired rows before
    // opening a preview, navigating or starting a new edit.
    if (
      !this.currentRows(owner) ||
      !this.rowsView?.matches(this.refs.rows, owner) ||
      !this.refs.rows.contains(event.currentTarget)
    )
      return;
    return owner.filteredVariables.find((v) => v.name === name);
  }

  currentRows(store) {
    return (
      !this.destroyed &&
      this.visible &&
      store &&
      !store.destroyed &&
      store.kernel &&
      !store.kernel.destroyed &&
      store === this.variableStore &&
      !store.refreshing &&
      !store.filtering &&
      !store.lastRefreshError &&
      this.refs.table &&
      !this.refs.table.inert
    );
  }

  handleEdit = (name, newValue) => {
    this.variableStore?.editVariable(name, newValue);
  };

  handleFilterChange = (text) => {
    this.variableStore?.setFilterText(text);
  };

  handleRefresh = () => {
    this.store.reconcileProvider();
    this.variableStore?.fetchVariables();
  };

  handleToggleAutoRefresh = () => {
    this.variableStore?.toggleAutoRefresh();
  };

  // jupyter-explorer is another package; hand it the name through the service
  // it provides. With that package absent there is simply nothing to jump to.
  handleExplore = (name, owner) => {
    if (!this.currentRows(owner)) return;
    const kernel = this.store.liveKernel;
    if (kernel) {
      this.store.explore(kernel, name);
    }
  };

  startEditing(variable, owner = this.variableStore) {
    if (!this.currentRows(owner)) return;
    const repr = variable.repr || {};
    this.editValue = repr.text || repr.pretty || "";
    // What the field started with. A repr is rarely valid Python — a summary
    // line never is — so committing it back unedited would only assign
    // garbage; an edit is submitted only when the user actually changed it.
    this.editOriginal = this.editValue;
    const document = this.element.ownerDocument;
    this.editing = {
      name: variable.name,
      owner,
      generation: owner.kernel.generation,
      request: { document, previous: document.activeElement },
    };
    this.update();
  }

  stopEditing() {
    this.editing = null;
    this.update();
  }

  submitEdit() {
    const edit = this.editing;
    if (!edit || !this.currentRows(edit.owner) || edit.generation !== edit.owner.kernel.generation)
      return;
    const value = this.editValue;
    // An updated namespace can remove the input before blur is delivered.
    // Retire the draft before starting work that might itself trigger blur.
    this.stopEditing();
    if (
      edit.name &&
      value !== "" &&
      value !== this.editOriginal &&
      edit.owner.filteredVariables.some((v) => v.name === edit.name)
    )
      this.handleEdit(edit.name, value);
  }

  renderValueCell(variable, owner) {
    const edit = this.editing;
    if (
      edit &&
      edit.name === variable.name &&
      edit.owner === owner &&
      edit.generation === owner.kernel.generation
    ) {
      return dom("input", {
        ref: "editInput",
        type: "text",
        className: "variable-editor native-key-bindings",
        attributes: { "aria-label": "Value of " + edit.name, size: "1" },
        value: this.editValue,
        onInput: (event) => {
          if (this.editing === edit) this.editValue = event.target.value;
        },
        onKeyDown: (event) => {
          if (
            this.editing !== edit ||
            event.isComposing ||
            (event.key !== "Enter" && event.key !== "Escape")
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Enter") this.submitEdit();
          else this.stopEditing();
        },
        onBlur: () => {
          if (this.editing === edit) this.submitEdit();
        },
      });
    }

    const name = variable.name;
    const preview = owner.preview;
    const expanded = preview?.name === name;
    const action = expanded ? "Hide preview of " + name : "Preview " + name;
    return dom(
      "div",
      {
        className: "variable-value editable",
        ref: expanded ? "preview" : undefined,
        title: "Double-click to edit",
        onDoubleClick: (event) => {
          const current = this.currentVariable(owner, name, event);
          if (current) this.startEditing(current, owner);
        },
      },
      renderRepr(variable.repr, expanded ? preview : null),
      variable.previewable
        ? dom(
            "button",
            {
              className: "btn btn-xs variable-preview",
              type: "button",
              title: action,
              attributes: { "aria-expanded": expanded ? "true" : "false", "aria-label": action },
              onClick: (event) => {
                if (this.currentVariable(owner, name, event)?.previewable)
                  owner.previewVariable(name);
              },
              onDoubleClick: (event) => event.stopPropagation(),
            },
            expanded ? "Hide preview" : "Preview",
          )
        : null,
      expanded && preview.loading
        ? dom("span", { className: "text-subtle" }, "Loading preview…")
        : null,
      expanded && preview.error ? dom("span", { className: "text-error" }, preview.error) : null,
    );
  }

  renderRow(variable, variableStore) {
    const name = variable.name;
    return dom(
      "tr",
      { key: variable.name, className: "variable-row" },
      dom(
        "td",
        { className: "variable-name" },
        dom(
          "a",
          {
            className: "variable-name-link",
            onClick: (event) => {
              if (this.currentVariable(variableStore, name, event))
                this.handleExplore(name, variableStore);
            },
            title: "Open in jupyter-explorer",
          },
          variable.name,
        ),
      ),
      dom("td", { className: "variable-type" }, variable.type),
      dom(
        "td",
        { className: "variable-value-cell" },
        this.renderValueCell(variable, variableStore),
      ),
    );
  }

  renderMessage(lines) {
    return dom(
      "div",
      { className: "sidebar variables-panel panel-empty-state" },
      dom("background-tips", null, dom("ul", { className: "centered background-message" }, lines)),
    );
  }

  render() {
    this.pendingRows = null;
    const kernel = this.store.liveKernel;
    if (this.destroyed) return dom("div", { className: "sidebar variables-panel" });

    // A destroyed wrapper throws from every getter; `destroyed` is the one
    // field that stays readable, and a kernel that is gone is no kernel.
    if (!kernel || kernel.destroyed) {
      return this.renderMessage([
        dom(
          "li",
          null,
          this.store.liveProvider === null ? "Kernel service unavailable" : "No kernel running",
        ),
      ]);
    }

    const isPythonKernel = kernel.language && kernel.language.toLowerCase() === "python";
    if (!isPythonKernel) {
      return this.renderMessage([
        dom("li", null, "The Variables panel only works with Python kernels"),
        dom(
          "li",
          { className: "text-subtle" },
          "Current kernel: ",
          kernel.displayName || kernel.language || "Unknown",
        ),
      ]);
    }

    const variableStore = this.variableStore;
    if (!variableStore) return dom("div", { className: "sidebar variables-panel" });
    const data = variableStore.filteredVariables;
    this.pendingRows = { data, owner: variableStore, generation: kernel.generation };
    if (
      this.editing &&
      (this.editing.owner !== variableStore ||
        this.editing.generation !== kernel.generation ||
        !data.some((v) => v.name === this.editing.name))
    )
      this.editing = null;
    const loading = variableStore.refreshing || variableStore.filtering;

    return dom(
      "div",
      { className: "sidebar variables-panel" },
      dom(
        "div",
        { className: "variables-controls" },
        dom(
          "div",
          { className: "filter-container" },
          dom(FilterEditor, {
            ref: "filter",
            value: variableStore.filterSource,
            onChange: this.handleFilterChange,
          }),
        ),
        dom(
          "div",
          { className: "btn-group" },
          dom(
            "label",
            {
              className: "input-label",
              title: "Re-read the namespace whenever the kernel falls idle",
            },
            dom("input", {
              className: "input-checkbox",
              type: "checkbox",
              checked: variableStore.autoRefresh,
              onChange: this.handleToggleAutoRefresh,
            }),
            "Auto",
          ),
          dom(
            "button",
            {
              className: "btn icon icon-repo-sync",
              onClick: this.handleRefresh,
              title: "Refresh variables",
            },
            "Refresh",
          ),
        ),
      ),
      dom(
        "div",
        {
          className: "variable-wrapper",
          ref: "port",
          attributes: { "data-scrollbar": "auto", "data-scroll-wheel": "" },
        },
        dom(
          "table",
          {
            className: "variable-table",
            ref: "table",
            attributes: { "aria-rowcount": String(data.length + 1) },
          },
          dom(
            "thead",
            null,
            dom(
              "tr",
              { className: "variable-header" },
              dom("th", null, "Name"),
              dom("th", null, "Type"),
              dom("th", null, "Value"),
            ),
          ),
          dom("tbody", { ref: "rows" }),
        ),
        (variableStore.filteredSnapshot?.truncated ||
          (variableStore.namespaceTruncated && !variableStore.filteredSnapshot)) &&
          !variableStore.filtering
          ? dom(
              "p",
              { className: "text-subtle" },
              "Some variables are outside the snapshot limit. Narrow the filter to find them.",
            )
          : null,
        variableStore.namespaceFilterError
          ? dom("p", { className: "text-error" }, variableStore.namespaceFilterError)
          : null,
        data.length === 0
          ? dom(
              "div",
              { className: "panel-empty-state" },
              loading
                ? dom(
                    "div",
                    { className: "dock-loading", attributes: { role: "status" } },
                    dom(
                      "span",
                      { className: "dock-loading-icon", attributes: { "aria-hidden": "true" } },
                      dom("span", { className: "icon icon-database" }),
                    ),
                    dom("span", null, "Loading variables…"),
                  )
                : dom(
                    "background-tips",
                    null,
                    dom(
                      "ul",
                      { className: "centered background-message" },
                      dom(
                        "li",
                        { className: variableStore.lastRefreshError ? "text-error" : "" },
                        variableStore.lastRefreshError ||
                          (variableStore.filterText
                            ? "No variables match the filter."
                            : "No variables to display."),
                      ),
                    ),
                  ),
            )
          : null,
      ),
      data.length && variableStore.lastRefreshError
        ? dom(
            "div",
            { className: "variables-refresh-error text-error", attributes: { role: "status" } },
            "Previous values. ",
            variableStore.lastRefreshError,
          )
        : null,
      data.length
        ? dom("span", { className: "dock-refresh-progress", attributes: { "aria-hidden": "true" } })
        : null,
    );
  }

  update() {
    if (!this.visible) {
      this.needsRender = true;
      return Promise.resolve();
    }
    return etch.update(this);
  }

  destroy() {
    this.variablesSubscription?.dispose();
    if (this.destroyed) return;
    this.destroyed = true;
    this.editing = null;
    this.rowsView?.dispose();
    this.rowsView = this.pendingRows = null;
    this.disposables.dispose();
    return etch.destroySync(this);
  }
}

module.exports = Variables;
