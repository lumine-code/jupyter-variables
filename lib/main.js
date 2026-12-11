const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const VariablesSession = require("./variables-session");

const VARIABLES_URI = "lumine://jupyter-variables";

let subscriptions = null;
let session = null;
let pane = null;
let connections = createConnections();

function createConnections() {
  return { output: [], explorer: [] };
}

function initialPackageBatchPending() {
  const packages = lumine.packages;
  return Boolean(
    packages?.activatePromise ||
    (packages?.hasLoadedInitialPackages?.() && !packages?.hasActivatedInitialPackages?.()),
  );
}

// A deserializer runs while the workspace is being restored, before initial
// package activation. Build the session in the hook Lumine guarantees before
// both paths, and keep it when activate() follows.
function initialize() {
  session ??= new VariablesSession(new ServiceSelection());
}

function activate() {
  initialize();
  subscriptions = new CompositeDisposable(
    session.onDidChangeCurrentKernel(() => lumine.commands.invalidateAvailability()),
    lumine.commands.add("lumine-workspace", {
      "jupyter-variables:toggle": () => lumine.workspace.toggleDockItem(getPane()),
      "jupyter-variables:toggle-focus": () => toggleFocus(),
      "jupyter-variables:refresh": {
        description: "Read the kernel's variables again, now.",
        isAvailable: () => {
          const kernel = session?.liveKernel;
          return Boolean(
            kernel && !kernel.destroyed && kernel.language?.toLowerCase() === "python",
          );
        },
        didDispatch: () => {
          const targetSession = session;
          targetSession?.reconcileProvider();
          return targetSession?.storeFor()?.fetchVariables();
        },
      },
    }),
    lumine.workspace.addOpener((uri) => (uri === VARIABLES_URI ? getPane() : undefined)),
    new Disposable(() => destroyPane()),
    new Disposable(() => {
      session?.destroy();
      session = null;
    }),
  );
}

// Reveal and focus the pane, or hand focus back to the centre when it already
// has it. This is what the keystroke binds rather than `toggle`: pressing it a
// second time should return you to your work, not hide a pane you are looking
// at. jupyter-monitor and jupyter-inspector use the same shape.
function toggleFocus() {
  const item = getPane();
  if (item.element.contains(item.element.ownerDocument.activeElement)) {
    lumine.workspace.getCenter().activate();
  } else {
    lumine.workspace.showDockItem(item, { focus: true })?.focus?.();
  }
}

function deactivate() {
  const previousConnections = connections;
  connections = createConnections();
  for (const edges of Object.values(previousConnections)) edges.length = 0;
  subscriptions?.dispose();
  subscriptions = null;
  // Also cover a pane made by the startup deserializer if activation never
  // completed (for example, a window closing during startup).
  destroyPane();
  session?.destroy();
  session = null;
  require("./output-renderer").set(null);
}

function consumeConnection(kind, service, apply) {
  const edges = connections[kind];
  const edge = { service };
  const refresh = () => {
    const active = edges.at(-1);
    const current = () => connections[kind] === edges && edges.at(-1) === active;
    apply(active?.service ?? null, current);
  };
  edges.push(edge);
  refresh();
  return new Disposable(() => {
    const index = edges.indexOf(edge);
    if (index < 0) return;
    const wasActive = index === edges.length - 1;
    edges.splice(index, 1);
    if (wasActive) refresh();
  });
}

function consumeJupyterKernel(provider, delivery) {
  initialize();
  const targetSession = session;
  const registration = targetSession.providerSelection.add(provider, delivery);
  const connect = () => {
    if (session === targetSession) targetSession.reconcileProvider();
  };
  const reconcile = () => {
    if (targetSession.liveProvider && initialPackageBatchPending()) queueMicrotask(connect);
    else connect();
  };
  try {
    reconcile();
  } catch (error) {
    registration.dispose();
    const errors = [error];
    try {
      connect();
    } catch (restoreError) {
      errors.push(restoreError);
    }
    if (errors.length > 1)
      throw new AggregateError(errors, "Unable to restore the kernel provider", {
        cause: error,
      });
    throw error;
  }
  return new Disposable(() => {
    registration.dispose();
    reconcile();
  });
}

/**
 * jupyter-repl's renderers, for coloured and sanitized values. Optional: the
 * table falls back to plain text without them.
 */
function consumeJupyterOutput(service) {
  const outputRenderer = require("./output-renderer");
  return consumeConnection("output", service, (next) => {
    if (outputRenderer.get() !== next) outputRenderer.set(next);
  });
}

/**
 * jupyter-explorer, so a name in the table can be opened in a grid. Optional:
 * without it the panel simply offers no jump.
 */
function consumeJupyterExplorer(service) {
  initialize();
  const targetSession = session;
  return consumeConnection("explorer", service, (next) => targetSession.setExplorer(next));
}

function adoptPane(item) {
  pane = item;
  item.onDidDestroy(() => {
    if (pane === item) {
      pane = null;
    }
  });
  return item;
}

function getPane() {
  initialize();
  if (pane && !pane.destroyed) {
    return pane;
  }

  const existing = lumine.workspace
    .getPaneItems()
    .find((item) => item.getURI?.() === VARIABLES_URI);
  if (existing) return adoptPane(existing);
  require("@lumine-code/etch").setScheduler(lumine.views);
  const VariablesPane = require("./variables-pane");
  return adoptPane(new VariablesPane(session));
}

function destroyPane() {
  const items = lumine.workspace.getPaneItems().filter((item) => item.getURI?.() === VARIABLES_URI);
  if (pane && !items.includes(pane)) {
    items.push(pane);
  }
  for (const item of items) {
    item.destroy();
  }
  pane = null;
}

function deserializeVariablesPane() {
  return getPane();
}

module.exports = {
  provideMcpTools() {
    return require("./mcp-tools").createTools(() => session);
  },
  provideBackgroundTips() {
    return {
      packageName: "jupyter-variables",
      tips: [
        "You can browse everything the kernel has in memory with {{ 'jupyter-variables:toggle-focus' | keystroke }}",
      ],
    };
  },

  initialize,
  activate,
  deactivate,
  deserializeVariablesPane,
  consumeJupyterKernel,
  consumeJupyterOutput,
  consumeJupyterExplorer,
  VARIABLES_URI,
  // The specs drive the session directly; nothing else should reach for it.
  getSession: () => session,
};
