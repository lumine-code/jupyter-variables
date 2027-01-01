"use strict";

const etch = require("@lumine-code/etch");
const { ListViewport } = require("lumine");
const outputRenderer = require("./output-renderer");

// The store replaces its objects on refresh. Keep a plain text summary until
// one of its displayed fields changes. A preview or an edit always patches
// through the normal rendering path, including any renderer replacement.
class VariableRow {
  constructor(rows, variable, index) {
    this.rows = rows;
    this.variable = variable;
    etch.initialize(this);
    this.setIndex(index);
  }

  setIndex(index) {
    if (this.index === index) return;
    this.index = index;
    this.element.setAttribute("aria-rowindex", String(index + 2));
  }

  plainText() {
    const { name, repr } = this.variable;
    const { panel, store } = this.rows;
    if (
      name === panel.editingName ||
      name === store.preview?.name ||
      typeof repr?.text !== "string" ||
      Object.keys(repr).length !== 1
    )
      return null;
    return repr.text;
  }

  render() {
    this.text = this.plainText();
    this.type = this.variable.type;
    this.previewable = this.variable.previewable;
    this.renderer = this.rows.renderer;
    return this.rows.panel.renderRow(this.variable, this.rows.store);
  }

  update() {
    if (
      this.text == null ||
      this.text !== this.plainText() ||
      this.type !== this.variable.type ||
      this.previewable !== this.variable.previewable ||
      this.renderer !== this.rows.renderer
    )
      return etch.updateSync(this);
  }

  rebind(variable, index) {
    this.variable = variable;
    this.update();
    this.setIndex(index);
  }

  destroy() {
    etch.destroySync(this);
  }
}

// The table body has no Etch children of its own. The same row can remain
// mounted across a filter, a new value or a distant scroll while editing.
module.exports = class VariableRows {
  constructor(panel, store, port, body) {
    this.panel = panel;
    this.store = store;
    this.body = body;
    this.generation = store.kernel.generation;
    this.viewport = new ListViewport(port, body, {
      estimate: 28,
      threshold: 120,
      key: (variable) => variable.name,
      mount: (variable, index) => new VariableRow(this, variable, index),
      pinned: () => this.pins,
      spacer: () => {
        const gap = body.ownerDocument.createElement("tr");
        gap.className = "variable-gap";
        gap.setAttribute("aria-hidden", "true");
        const cell = gap.insertCell();
        cell.colSpan = 3;
        return gap;
      },
    });
    this.pins = [];
    body.addEventListener("keydown", this.navigate);
  }

  matches(body, store) {
    return (
      this.body === body &&
      this.store === store &&
      !store.destroyed &&
      store.kernel &&
      !store.kernel.destroyed &&
      this.generation === store.kernel.generation
    );
  }

  update(variables) {
    this.renderer = outputRenderer.get();
    const first = variables.find((v) => v.previewable);
    const last = variables.findLast((v) => v.previewable);
    this.pins = [this.panel.editingName, this.store.preview?.name, first?.name, last?.name];
    this.viewport.setItems(variables);
  }

  refsFor(name) {
    if (name == null) return;
    const index = this.viewport.positions.get(name);
    return this.viewport.mounted.get(index)?.refs;
  }

  // Tab should also find the next preview button when many rows without
  // a button separate it from the current one. Preserve the sticky heading.
  navigate = (event) => {
    if (
      event.key !== "Tab" ||
      event.defaultPrevented ||
      event.isComposing ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      !event.target.matches("button.variable-preview,input.variable-editor")
    )
      return;
    if (!this.panel.currentRows(this.store) || !this.matches(this.panel.refs.rows, this.store))
      return;
    const viewport = this.viewport;
    let index = viewport.byElement.get(event.target.closest("tr"));
    if (index == null) return;
    const step = event.shiftKey ? -1 : 1;
    const items = viewport.items;
    for (index += step; index >= 0 && index < items.length; index += step) {
      const current = items[index];
      if (!current.previewable && current.name !== this.panel.editingName) continue;
      lumine.scrollbars.interrupt(viewport.port);
      if (
        viewport.items !== items ||
        !this.panel.currentRows(this.store) ||
        !this.matches(this.panel.refs.rows, this.store)
      )
        return;
      const row = viewport.reveal(index);
      const target = row?.querySelector("button.variable-preview,input.variable-editor");
      if (!target || !this.panel.currentRows(this.store) || !this.body.contains(target)) return;
      event.preventDefault();
      const bottom = this.body.previousElementSibling.getBoundingClientRect().bottom;
      const offset = row.getBoundingClientRect().top - bottom;
      if (offset < 0) viewport.port.scrollTop += offset;
      target.focus({ preventScroll: true });
      return;
    }
  };

  dispose() {
    this.body.removeEventListener("keydown", this.navigate);
    this.viewport.dispose();
  }
};
