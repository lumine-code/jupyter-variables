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
  constructor(providerSelection = null) {
    this.emitter = new Emitter();
    this.providerSelection = providerSelection;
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

  get liveProvider() {
    if (this.destroyed) return null;
    return this.providerSelection ? (this.providerSelection.current ?? null) : this.provider;
  }

  get liveKernel() {
    return this.liveProvider === this.provider ? this.kernel : null;
  }

  reconcileProvider() {
    this.setProvider(this.liveProvider);
  }

  setProvider(provider) {
    if (this.destroyed || provider === this.provider) return;
    const previousSubscriptions = this.subscriptions;
    const subscriptions = (this.subscriptions = []);
    const previousStores = [...this.stores.values()];
    this.stores.clear();
    this.provider = provider;
    this.kernel = null;
    const current = () =>
      !this.destroyed && this.subscriptions === subscriptions && this.liveProvider === provider;
    for (const subscription of previousSubscriptions) {
      subscription.dispose();
    }
    for (const store of previousStores) store.destroy();
    if (provider) {
      const observe = (subscribe) => {
        if (!current()) return;
        const subscription = subscribe();
        if (current()) subscriptions.push(subscription);
        else subscription.dispose();
      };
      observe(() =>
        provider.onDidChangeKernel((kernel) => {
          if (current()) this.setKernel(kernel);
        }),
      );
      observe(() =>
        provider.onDidRemoveKernel((kernel) => {
          if (current()) this.forget(kernel);
        }),
      );
    }
    if (!current()) return;
    const kernel = provider?.getActiveKernel();
    if (current()) this.setKernel(kernel, true);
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
  storeFor(kernel = this.liveKernel) {
    const subscriptions = this.subscriptions;
    const current = () =>
      !this.destroyed &&
      this.subscriptions === subscriptions &&
      this.liveProvider === this.provider;
    if (!kernel || !current()) {
      return null;
    }
    if (!this.stores.has(kernel)) {
      const store = new VariablesStore(kernel, this.viewActive && kernel === this.kernel, current);
      if (!current()) {
        store.destroy();
        return null;
      }
      this.stores.set(kernel, store);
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
    this.providerSelection?.dispose();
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
