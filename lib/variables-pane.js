const { CompositeDisposable, Disposable, Emitter } = require("lumine");
const Variables = require("./variables");

const VARIABLES_URI = "lumine://jupyter-variables";

class VariablesPane {
  constructor(session) {
    this.emitter = new Emitter();
    this.session = session;
    this.destroyed = false;
    this.element = document.createElement("div");
    this.element.classList.add("jupyter-variables");
    this.element.tabIndex = -1;

    this.component = new Variables({ store: session });
    this.element.appendChild(this.component.element);

    this.disposer = new CompositeDisposable(
      lumine.workspace.observeDockItemVisibility(this, (visible) => {
        this.session.setViewActive(visible);
        this.component.setVisible(visible);
      }),
      new Disposable(() => this.session.setViewActive(false)),
      new Disposable(() => this.component.destroy()),
      new Disposable(() => this.element.remove()),
      new Disposable(() => this.emitter.emit("did-destroy")),
      this.emitter,
    );
  }

  getTitle = () => "Variables";
  getIconName = () => "database";
  getURI = () => VARIABLES_URI;
  getSingletonKey = () => "jupyter-variables:main";
  isDestroyed = () => this.destroyed;
  getDefaultLocation = () => "right";
  getAllowedLocations = () => ["right", "left"];

  getJupyterKernel() {
    return this.session.liveKernel;
  }
  onDidChangeJupyterKernel(callback) {
    return this.session.onDidChangeCurrentKernel(callback);
  }

  serialize() {
    return { deserializer: "jupyter-variables/VariablesPane" };
  }

  focus = () => {
    const filter = this.element.querySelector("lumine-text-editor");
    (filter || this.element).focus?.({ preventScroll: true });
  };

  /**
   * Notify the workspace when this item is destroyed directly.
   *
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.disposer.dispose();
  }
}

module.exports = VariablesPane;
module.exports.VARIABLES_URI = VARIABLES_URI;
