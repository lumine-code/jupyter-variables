const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const VariablesSession = require("./variables-session");

const VARIABLES_URI = "lumine://jupyter-variables";

let subscriptions = null;
let session = null;
let pane = null;
const explorerConnections = [];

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
  // A restored item can precede activation. Retire our references first so
  // a synchronous reopen cannot be cleared by the old item's cleanup.
  const cleanup = subscriptions ?? new CompositeDisposable();
  const retired = session;
  const item = pane ?? (retired && restoredPane());
  subscriptions = null;
  explorerConnections.length = 0;
  session = null;
  pane = null;
  cleanup.add(new Disposable(() => require("./output-renderer").clear()));
  if (item) cleanup.add(new Disposable(() => item.destroy()));
  if (retired) cleanup.add(new Disposable(() => retired.destroy()));
  cleanup.dispose();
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
function consumeJupyterOutput(service, delivery) {
  return require("./output-renderer").consume(service, delivery);
}

/**
 * jupyter-explorer, so a name in the table can be opened in a grid. Optional:
 * without it the panel simply offers no jump.
 */
function consumeJupyterExplorer(service) {
  initialize();
  const targetSession = session;
  const edge = { service };
  explorerConnections.push(edge);
  targetSession.setExplorer(service ?? null);
  return new Disposable(() => {
    const index = explorerConnections.indexOf(edge);
    if (index < 0) return;
    const wasActive = index === explorerConnections.length - 1;
    explorerConnections.splice(index, 1);
    if (wasActive) targetSession.setExplorer(explorerConnections.at(-1)?.service ?? null);
  });
}

function restoredPane() {
  // A matching URI from a different session does not belong to this package generation.
  return lumine.workspace
    .getPaneItemsForURI(VARIABLES_URI)
    .find((item) => item.session === session && !item.destroyed);
}

function getPane() {
  initialize();
  if (pane && !pane.destroyed) return pane;

  let item = restoredPane();
  if (!item) {
    require("@lumine-code/etch").setScheduler(lumine.views);
    const VariablesPane = require("./variables-pane");
    item = new VariablesPane(session);
  }
  pane = item;
  item.onDidDestroy(() => {
    if (pane === item) pane = null;
  });
  return item;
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
