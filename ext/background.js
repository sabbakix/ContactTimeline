"use strict";
(async () => {
  const ports = new Set();
  const send = (port, msg) => { try { port.postMessage(msg); } catch { ports.delete(port); } };
  const all = msg => ports.forEach(p => send(p, msg));
  let indexer = null, startError = "";

  // Changes are grouped, so that a long scan does not flood an open view.
  let pending = new Map(), timer = 0, statusAt = 0, statusTimer = 0;
  function flush() {
    timer = 0;
    if (pending.size) all({ type: "addresses", items: [...pending.values()] });
    pending = new Map();
  }
  function sendStatus() {
    clearTimeout(statusTimer);
    statusTimer = 0;
    statusAt = Date.now();
    all({ type: "status", status: indexer.status() });
  }
  function emit(type, data) {
    if (type === "addresses") {
      for (const x of data) pending.set(x.a, x);
      timer ||= setTimeout(flush, 1000);
    } else if (type === "reset") {
      pending.clear();
      ports.forEach(snapshot);
    } else if (!statusTimer) {
      statusTimer = setTimeout(sendStatus, Math.max(0, 500 - (Date.now() - statusAt)));
    }
  }
  function snapshot(port) {
    if (startError) return send(port, { type: "error", text: startError });
    if (!indexer) return;
    const items = [...indexer.index.addresses.values()];
    send(port, { type: "reset" });
    for (let i = 0; i < items.length; i += 5000) send(port, { type: "addresses", items: items.slice(i, i + 5000) });
    send(port, { type: "status", status: indexer.status() });
    if (waitingGoto) { send(port, waitingGoto); waitingGoto = null; }
  }

  let lookups = 0;
  // Looks up the messages next to the open one, until the user asks for another.
  async function prepare(items) {
    const mine = lookups;
    for (const item of items) {
      if (mine !== lookups) return;
      await indexer.find(item);
    }
  }

  messenger.runtime.onConnect.addListener(port => {
    ports.add(port);
    port.onDisconnect.addListener(() => ports.delete(port));
    port.onMessage.addListener(async msg => {
      if (!indexer) return;
      try {
        if (msg.type === "rebuild") await indexer.rebuild();
        else if (msg.type === "history") send(port, { type: "history", key: msg.key, items: await indexer.history(msg.addrs, msg.account) });
        else if (msg.type === "totals") send(port, { type: "totals", account: msg.account, items: await indexer.accountTotals(msg.account) });
        else if (msg.type === "prepare") await prepare(msg.items);
        else if (msg.type === "find" && ++lookups) send(port, { type: "found", m: msg.item.m, header: await indexer.find(msg.item) });
      } catch (e) {
        console.error("Contact Timeline:", e);
        if (msg.type === "find") send(port, { type: "found", m: msg.item.m, header: null });
      }
    });
    snapshot(port);
  });

  // "Open in Contact Timeline" in the message list.
  let waitingGoto = null;   // for a view that is still opening
  messenger.menus.create({ id: "open-timeline", title: messenger.i18n.getMessage("menuOpen"), contexts: ["message_list"] });
  messenger.menus.onClicked.addListener(async info => {
    const header = info.menuItemId === "open-timeline" && info.selectedMessages?.messages[0];
    if (!header || !indexer) return;
    try {
      const msg = { type: "goto", ...await indexer.locate(header) };
      clearTimeout(timer);
      flush();
      if (ports.size) all(msg);
      else waitingGoto = msg;
      await openView();
    } catch (e) { console.error("Contact Timeline:", e); }
  });

  let space;
  const openView = () => space ? messenger.spaces.open(space.id) : messenger.tabs.create({ url });
  const url = messenger.runtime.getURL("view.html");
  const props = { title: "Contact Timeline", defaultIcons: "icons/icon.svg" };
  try {
    [space] = await messenger.spaces.query({ isSelfOwned: true });
    space ||= await messenger.spaces.create("contact_timeline", url, props);
  } catch (e) { console.error("Contact Timeline:", e); }
  messenger.browserAction.onClicked.addListener(openView);

  try {
    indexer = new CHIndexer(messenger, await CHIndex.open(), emit);
  } catch (e) {
    startError = String(e?.message || e);
    ports.forEach(snapshot);
    throw e;
  }
  ports.forEach(snapshot);

  const guard = p => p.catch(e => console.error("Contact Timeline:", e));
  let resync = 0;
  const syncSoon = () => { clearTimeout(resync); resync = setTimeout(() => guard(indexer.sync()), 3000); };
  const { messages, folders, accounts, identities } = messenger;
  messages.onNewMailReceived.addListener((folder, list) => guard(indexer.arrived(list)), true);
  messages.onCopied.addListener((from, to) => guard(indexer.arrived(to)));
  messages.onMoved.addListener((from, to) => guard(indexer.arrived(to).then(() => indexer.left(from))));
  messages.onDeleted.addListener(list => guard(indexer.left(list)));
  folders.onFolderInfoChanged.addListener((folder, info) => {
    if (info.totalMessageCount !== undefined) indexer.folderChanged(folder);
  });
  for (const e of [folders.onCreated, folders.onRenamed, folders.onMoved, folders.onCopied, folders.onDeleted, folders.onUpdated,
    accounts.onCreated, accounts.onDeleted, identities.onCreated, identities.onDeleted, identities.onUpdated]) e.addListener(syncSoon);

  guard(indexer.sync());
  // At startup Thunderbird may still be loading its folders.
  for (const seconds of [2, 5, 10, 30]) setTimeout(() => guard(indexer.sync()), seconds * 1000);
  setTimeout(() => { indexer.starting = false; guard(indexer.sync()); }, 90000);
  // Picks up headers that Thunderbird downloads later without reporting a change.
  setInterval(() => guard(indexer.sync()), 30 * 60000);
})();
