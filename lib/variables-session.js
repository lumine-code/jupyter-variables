const { Emitter } = require("lumine");
const { VariablesStore } = require("./variables-store");

/**
 * What the panel sees: the active kernel, and one namespace store per kernel.
 *
 * The stores used to hang off `jupyter-repl`'s internal Kernel objects. This
 * package only ever holds the wrappers `jupyter.kernel` hands over, so it keeps
 * its own map and drops an entry when its kernel goes.
 */
class VariablesSession {
  constructor() {
    this.emitter = new Emitter();
    this.provider = null;
    this.explorer = null;
    this.kernel = null;
    this.stores = new Map();
    this.subscriptions = [];
    this.viewActive = false;
  }

  /**
   * Invoke the callback whenever the active kernel changes, including to null.
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidChangeCurrentKernel(callback) {
    return this.emitter.on("did-change-kernel", callback);
  }

  setProvider(provider) {
    if (this.destroyed || provider === this.provider) return;
    const previousSubscriptions = this.subscriptions;
    const subscriptions = (this.subscriptions = []);
    const current = () => this.subscriptions === subscriptions && !this.destroyed;
    for (const subscription of previousSubscriptions) {
      subscription.dispose();
    }
    for (const store of this.stores.values()) store.destroy();
    this.stores.clear();
    this.provider = provider;
    if (provider) {
      subscriptions.push(
        provider.onDidChangeKernel((kernel) => {
          if (current()) this.setKernel(kernel);
        }),
        provider.onDidRemoveKernel((kernel) => {
          if (current()) this.forget(kernel);
        }),
      );
    }
    this.setKernel(provider ? provider.getActiveKernel() : null, true);
  }

  setExplorer(service) {
    this.explorer = service;
  }

  /**
   * Show a name in jupyter-explorer, if that package is installed.
   * @param {JupyterKernel} kernel
   * @param {String} name
   */
  explore = (kernel, name) => {
    this.explorer?.explore(kernel, name);
  };

  setKernel(kernel, force = false) {
    if (!force && kernel === this.kernel) {
      return;
    }
    this.kernel = kernel || null;
    for (const [owner, store] of this.stores) {
      store.setActive(this.viewActive && owner === this.kernel);
    }
    this.emitter.emit("did-change-kernel", this.kernel);
  }

  /**
   * Whether the Variables panel is on screen. A closed panel has no reason to
   * keep re-reading namespaces, so the stores drop their idle subscriptions
   * while nothing is looking and pick them back up — flags intact — when the
   * panel reopens.
   * @param {Boolean} active
   */
  setViewActive(active) {
    this.viewActive = Boolean(active);
    for (const [owner, store] of this.stores) {
      store.setActive(this.viewActive && owner === this.kernel);
    }
  }

  /**
   * The namespace store for a kernel, made on first ask.
   * @param {JupyterKernel} [kernel] - Defaults to the active one
   * @returns {VariablesStore|null}
   */
  storeFor(kernel = this.kernel) {
    if (this.destroyed || !kernel) {
      return null;
    }
    if (!this.stores.has(kernel)) {
      this.stores.set(
        kernel,
        new VariablesStore(kernel, this.viewActive && kernel === this.kernel),
      );
    }
    return this.stores.get(kernel);
  }

  forget(kernel) {
    this.stores.get(kernel)?.destroy();
    this.stores.delete(kernel);
    if (this.kernel === kernel) {
      this.setKernel(null);
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.subscriptions = [];
    for (const store of this.stores.values()) {
      store.destroy();
    }
    this.stores.clear();
    this.provider = null;
    this.explorer = null;
    this.setKernel(null);
    this.emitter.dispose();
  }
}

module.exports = VariablesSession;
