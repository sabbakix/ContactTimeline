"use strict";
const $ = id => document.getElementById(id);
const ROW = 56;
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

const addresses = new Map();
let manual = {}, names = {}, book = new Map();
let port = null;
let account = "", accountTotals = null;   // account filter
let contacts = [], shown = [], selected = null, editing = null;

// --- data ----------------------------------------------------------------
let timer = 0;
function regroupSoon() { timer ||= setTimeout(regroup, 200); }
function regroup() {
  clearTimeout(timer);
  timer = 0;
  contacts = CH.groupContacts(addresses.values(), manual, names, book);
  if (account) contacts = CH.limitContacts(contacts, accountTotals || new Map());
  filter();
}
function filter() {
  const words = $("search").value.toLowerCase().split(/\s+/).filter(Boolean);
  shown = !words.length ? contacts : contacts.filter(c => {
    const text = (c.name + " " + c.addresses.map(x => x.a + " " + x.name).join(" ")).toLowerCase();
    return words.every(w => text.includes(w));
  });
  $("count").textContent = account && !accountTotals ? t("loading") : tn("contacts", shown.length);
  $("spacer").style.height = shown.length * ROW + "px";
  drawRows();
  if (!editing) drawDetail();
}
function drawAccounts(list) {
  const box = $("account"), key = JSON.stringify(list);
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  if (account && !list.some(a => a.id === account)) setAccount("");
  box.replaceChildren(new Option(t("allAccounts"), ""), ...list.map(a => new Option(a.name, a.id)));
  box.value = account;
}
function setAccount(id) {
  account = id;
  accountTotals = null;
  if (id) port.postMessage({ type: "totals", account: id });
  $("list").scrollTop = 0;
  regroup();
}
let totalsTimer = 0;
function refreshTotals() {
  if (account) totalsTimer ||= setTimeout(() => { totalsTimer = 0; if (account) port.postMessage({ type: "totals", account }); }, 2000);
}
$("account").addEventListener("change", () => setAccount($("account").value));
// A contact is remembered by one address, because regrouping changes its id.
const current = () => selected && contacts.find(c => c.addresses.some(x => x.a === selected));

async function loadChoices() {
  const s = await messenger.storage.local.get({ manual: {}, names: {} });
  manual = s.manual;
  names = s.names;
}
async function loadBook() {
  const map = new Map();
  for (const b of await messenger.addressBooks.list()) {
    let cards = [];
    try { cards = await messenger.contacts.list(b.id); } catch (e) { console.warn("Contact Timeline: address book not readable", b.name, e); }
    for (const card of cards) {
      const p = card.properties;
      const v = CH.parseVCard(p.vCard);
      const emails = v.emails.length ? v.emails : [p.PrimaryEmail, p.SecondEmail].filter(Boolean).map(x => x.toLowerCase());
      for (const a of emails) if (!map.has(a)) map.set(a, { card: card.id, name: v.name || p.DisplayName || "" });
    }
  }
  book = map;
}
const saveChoices = c => messenger.storage.local.set(c);

// --- status --------------------------------------------------------------
function drawStatus(s) {
  drawAccounts(s.accounts);
  $("bar").hidden = !s.indexing;
  if (s.indexing) {
    $("status-title").textContent = t("indexing", s.percent);
    $("status-detail").textContent = [t("indexed", number(s.done), number(s.total)),
      s.remaining == null ? t("timeUnknown") : t("timeLeft", CH.formatDuration(s.remaining, t, tn)), s.folder].filter(Boolean).join(" · ");
    $("bar").value = s.percent;
  } else if (s.waiting) {
    $("status-title").textContent = t("starting");
    $("status-detail").textContent = t("waitingFolders");
  } else {
    $("status-title").textContent = t(s.updating ? "updating" : s.unreadable.length || s.missing || s.failed ? "incomplete" : "upToDate");
    $("status-detail").textContent = tn("emails", s.total - s.missing);
  }
  const notes = [];
  if (s.indexing) notes.push(t("noteIndexing"));
  if (s.missing) notes.push(t("noteMissing", number(s.missing), number(s.missingFolders)));
  if (s.unreadable.length) {
    const paths = s.unreadable.slice(0, 3).map(p => p.replace(/^\//, "")).join(", ") + (s.unreadable.length > 3 ? "…" : "");
    notes.push(tn("noteUnreadable", s.unreadable.length, paths));
  }
  if (s.failed) notes.push(tn("noteFailed", s.failed));
  $("status-note").textContent = notes.join(" ");
}

// --- list ----------------------------------------------------------------
function when(ms) {
  if (!ms) return "";
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(LANG, { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString(LANG, { day: "2-digit", month: "2-digit", year: "numeric" });
}
function drawRows() {
  const box = $("list");
  const first = Math.max(0, Math.floor(box.scrollTop / ROW) - 5);
  const last = Math.min(shown.length, first + Math.ceil(box.clientHeight / ROW) + 10);
  const active = current();
  $("rows").style.top = first * ROW + "px";
  $("rows").replaceChildren(...shown.slice(first, last).map((c, i) => {
    const row = el("div", "row" + (c === active ? " sel" : ""));
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", c === active);
    row.setAttribute("aria-posinset", first + i + 1);
    row.setAttribute("aria-setsize", shown.length);
    const a = el("div"), b = el("div", "sub");
    a.append(el("span", "name", c.name), el("span", "", when(c.last)));
    const more = c.addresses.length - 1;
    b.append(el("span", "", c.addresses[0].a + (more ? " " + tn("moreAddresses", more) : "")),
      el("span", "", number(c.in + c.out)));
    row.append(a, b);
    row.addEventListener("click", () => select(c));
    return row;
  }));
}
function select(c) {
  selected = c.addresses[0].a;
  editing = null;
  drawRows();
  drawDetail();
}
$("list").addEventListener("scroll", drawRows);
window.addEventListener("resize", () => { drawRows(); drawMails(); });
$("search").addEventListener("input", () => { $("list").scrollTop = 0; filter(); });
$("list").addEventListener("keydown", e => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step || !shown.length) return;
  e.preventDefault();
  const i = Math.max(0, Math.min(shown.length - 1, shown.indexOf(current()) + step));
  const box = $("list");
  if (i * ROW < box.scrollTop) box.scrollTop = i * ROW;
  else if ((i + 1) * ROW > box.scrollTop + box.clientHeight) box.scrollTop = (i + 1) * ROW - box.clientHeight;
  select(shown[i]);
});

// --- contact -------------------------------------------------------------
const counts = x => `${tn("received", x.in)} · ${tn("sent", x.out)}`;
function button(text, action, cls) { const b = el("button", cls, text); b.addEventListener("click", action); return b; }

function drawDetail() {
  const box = $("detail"), c = current();
  box.classList.toggle("history", !!c && !editing);
  if (!c) { hist.key = ""; Reader.close(); return box.replaceChildren(el("p", "dim", t("selectContact"))); }
  if (editing) return drawEditor(box, c);
  loadHistory(c);

  const head = el("div", "head"), title = el("div");
  title.append(el("h1", "", c.name), el("div", "dim", c.addresses.map(x => x.a).join(", ")), el("div", "dim", counts(c)));
  const buttons = el("div", "buttons");
  buttons.append(button(t("manage"), () => {
    editing = { items: new Map(c.addresses.map(x => [x.a, true])), name: names[c.id] || "", find: "" };
    drawDetail();
  }));
  if (c.manual) buttons.append(button(t("resetGroup"), async () => {
    const m = { ...manual }, n = { ...names };
    for (const x of c.addresses) delete m[x.a];
    delete n[c.id];
    await saveChoices({ manual: m, names: n });
  }));
  head.append(title, buttons);
  box.classList.toggle("many", c.addresses.length > 1);
  if ($("mails")) box.querySelector(".head").replaceWith(head);
  else box.replaceChildren(head, historyList());
  drawMails();
}

// --- history -------------------------------------------------------------
const MAIL = 34;
const hist = { key: "", stale: false, items: null, asc: false, active: "", wanted: "" };

function loadHistory(c) {
  const addrs = c.addresses.map(x => x.a).sort(), key = [account, ...addrs].join(" ");
  if (key === hist.key && !hist.stale) return;
  if (key !== hist.key) {
    Object.assign(hist, { items: null, active: "", wanted: "" });
    if ($("mails")) $("mails").scrollTop = 0;
    Reader.close();
  }
  Object.assign(hist, { key, stale: false });
  port.postMessage({ type: "history", key, addrs, account });
}
function gotHistory(msg) {
  if (msg.key !== hist.key) return;
  // The selected email keeps its place when others are added above it.
  const place = () => hist.active && hist.items ? hist.items.findIndex(x => x.m === hist.active) : -1;
  const before = place();
  hist.items = hist.asc ? msg.items.reverse() : msg.items;
  const after = place(), box = $("mails");
  drawMails();
  if (box && before >= 0 && after >= 0 && after !== before) {
    box.scrollTop += (after - before) * MAIL;
    drawMails();
  }
  showWanted();
}
// Scrolls the history to the message chosen in Thunderbird, once it is there.
function showWanted() {
  const i = hist.wanted && hist.items ? hist.items.findIndex(x => x.m === hist.wanted) : -1;
  if (i < 0) return;
  hist.active = hist.wanted;
  hist.wanted = "";
  const box = $("mails");
  box.scrollTop = Math.max(0, i * MAIL - box.clientHeight / 2);
  drawMails();
}
function goTo({ item, addrs }) {
  editing = null;
  $("search").value = "";
  if (account) { $("account").value = ""; account = ""; accountTotals = null; }
  selected = addrs.find(a => addresses.has(a)) || addrs[0] || null;
  regroup();
  const i = shown.indexOf(current());
  if (i >= 0) {
    const box = $("list");
    if (i * ROW < box.scrollTop || (i + 1) * ROW > box.scrollTop + box.clientHeight) box.scrollTop = Math.max(0, i * ROW - box.clientHeight / 2);
    drawRows();
    hist.wanted = item.m;
  } else {
    $("detail").replaceChildren(el("p", "dim", t("noHistory", selected || t("thisContact"))));
  }
  openMail(item);
  showWanted();
}
function historyList() {
  const wrap = el("div", "mailbox"), cols = el("div", "mail cols"), box = el("div"), spacer = el("div"), rows = el("div");
  const sort = button("", () => {
    hist.asc = !hist.asc;
    hist.items?.reverse();
    $("mails").scrollTop = 0;
    drawMails();
  });
  sort.id = "sort";
  cols.append(sort, el("span", "dir"), el("span", "subject", t("subject")), el("span", "with", t("address")), el("span", "account", t("account")));
  box.id = "mails";
  box.tabIndex = 0;
  box.setAttribute("role", "listbox");
  box.setAttribute("aria-label", t("history"));
  spacer.id = "mail-spacer";
  rows.id = "mail-rows";
  spacer.append(rows);
  box.append(spacer);
  box.addEventListener("scroll", drawMails);
  box.addEventListener("click", e => { const i = e.target.closest(".mail")?.dataset.i; if (i) preview(+i, 1); });
  box.addEventListener("keydown", e => {
    if (!hist.items?.length) return;
    const at = hist.items.findIndex(x => x.m === hist.active);
    if (e.key === "Enter" && at >= 0) return openMail(hist.items[at]);
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    preview(Math.max(0, Math.min(hist.items.length - 1, at + step)), step, 120);
  });
  const note = el("div", "note");
  note.id = "mail-note";
  note.setAttribute("role", "status");
  wrap.append(cols, box, note);
  return wrap;
}
// Selects a row and shows its email. With the arrow keys the email follows after a short
// wait, so that holding a key down does not read every message on the way.
let previewTimer = 0;
function preview(i, step, wait = 0) {
  const item = hist.items[i];
  hist.active = item.m;
  clearTimeout(previewTimer);
  const run = () => {
    if (hist.active !== item.m) return;
    openMail(item);
    reveal(i);
    const at = hist.items.indexOf(item);
    const near = at < 0 ? [] : [at + step, at - step, at + 2 * step].map(k => hist.items[k]).filter(Boolean);
    port.postMessage({ type: "prepare", items: near });
  };
  if (wait) previewTimer = setTimeout(run, wait);
  else run();
  reveal(i);
}
function reveal(i) {
  const box = $("mails");
  if (i * MAIL < box.scrollTop) box.scrollTop = i * MAIL;
  else if ((i + 1) * MAIL > box.scrollTop + box.clientHeight) box.scrollTop = (i + 1) * MAIL - box.clientHeight;
  drawMails();
}
function openMail(item) {
  if (!Reader.open(item)) return;
  port.postMessage({ type: "find", item });
}
const stamp = ms => ms ? new Date(ms).toLocaleString(LANG, { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).replace(",", "") : "";
function drawMails() {
  const box = $("mails");
  if (!box) return;
  const items = hist.items || [];
  $("sort").textContent = t("date") + " " + (hist.asc ? "▲" : "▼");
  $("sort").title = t(hist.asc ? "oldestFirst" : "newestFirst");
  $("mail-note").textContent = t(hist.items ? "historyHint" : "loading");
  $("mail-spacer").style.height = items.length * MAIL + "px";
  const first = Math.max(0, Math.floor(box.scrollTop / MAIL) - 5);
  const last = Math.min(items.length, first + Math.ceil(box.clientHeight / MAIL) + 10);
  $("mail-rows").style.top = first * MAIL + "px";
  $("mail-rows").replaceChildren(...items.slice(first, last).map((x, k) => {
    const row = el("div", `mail ${x.out ? "out" : "in"}` + (x.m === hist.active ? " sel" : ""));
    row.dataset.i = first + k;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", x.m === hist.active);
    const dir = el("span", "dir", x.out ? "↑" : "↓");
    dir.title = t(x.out ? "dirSent" : "dirReceived");
    dir.setAttribute("aria-label", dir.title);
    const subject = el("span", "subject", x.s || t("noSubject"));
    subject.title = x.s;
    row.append(el("span", "date", stamp(x.d)), dir, subject, el("span", "with", x.with), el("span", "account", x.account));
    return row;
  }));
}

function drawEditor(box, c) {
  const list = el("div"), results = el("div");
  const save = button(t("save"), async () => {
    const together = [], apart = [];
    for (const [a, on] of editing.items) (on ? together : apart).push(a);
    const next = CH.editManual(manual, names, together, apart, editing.name.trim(), () => "m:" + crypto.randomUUID());
    selected = together[0];
    await saveChoices(next);
    editing = null;
    await loadChoices();
    regroup();
  }, "main");
  const drawList = () => {
    list.replaceChildren(...[...editing.items].map(([a, on]) => {
      const row = el("label", "addr"), check = el("input");
      check.type = "checkbox";
      check.checked = on;
      const note = el("span", "dim", t(on ? "together" : "apart"));
      check.addEventListener("change", () => {
        editing.items.set(a, check.checked);
        note.textContent = t(check.checked ? "together" : "apart");
        save.disabled = ![...editing.items.values()].includes(true);
      });
      row.append(check, el("span", "", a), note);
      return row;
    }));
    save.disabled = ![...editing.items.values()].includes(true);
  };
  const drawResults = () => {
    const q = editing.find.trim().toLowerCase();
    const found = [];
    if (q.length > 1) for (const x of addresses.values()) {
      if (!editing.items.has(x.a) && (x.a + " " + x.name.toLowerCase()).includes(q)) found.push(x);
      if (found.length === 8) break;
    }
    results.replaceChildren(...found.map(x => {
      const row = el("div", "addr");
      row.append(el("span", "", x.name ? `${x.name} · ${x.a}` : x.a), button(t("add"), () => {
        editing.items.set(x.a, true);
        drawList();
        drawResults();
      }));
      return row;
    }));
    if (q.length > 1 && !found.length) results.append(el("p", "dim", t("noAddress")));
  };
  const input = (type, label, value, action) => {
    const wrap = el("div", "field"), i = el("input");
    i.type = type;
    i.value = value;
    i.placeholder = label;
    i.setAttribute("aria-label", label);
    i.addEventListener("input", () => action(i.value));
    wrap.append(i);
    return wrap;
  };
  const buttons = el("div", "buttons");
  buttons.append(save, button(t("cancel"), () => { editing = null; drawDetail(); }));
  drawList();
  drawResults();
  box.replaceChildren(el("h1", "", c.name),
    el("div", "dim", t("manageHelp")),
    el("h2", "", t("contactName")), input("text", t("automatic"), editing.name, v => { editing.name = v; }),
    el("h2", "", t("addresses")), list,
    el("h2", "", t("linkAddress")), input("search", t("searchAddress"), editing.find, v => { editing.find = v; drawResults(); }),
    results, buttons);
}

// --- start ---------------------------------------------------------------
messenger.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  await loadChoices();
  regroup();
});
let bookTimer = 0;
const bookSoon = () => { clearTimeout(bookTimer); bookTimer = setTimeout(() => loadBook().then(regroup), 1000); };
for (const e of [messenger.contacts.onCreated, messenger.contacts.onUpdated, messenger.contacts.onDeleted,
  messenger.addressBooks.onCreated, messenger.addressBooks.onDeleted]) e.addListener(bookSoon);

(async () => {
  await loadChoices();
  await loadBook().catch(e => console.error("Contact Timeline:", e));
  port = messenger.runtime.connect();
  port.onMessage.addListener(msg => {
    if (msg.type === "status") drawStatus(msg.status);
    else if (msg.type === "history") gotHistory(msg);
    else if (msg.type === "totals") {
      if (msg.account !== account) return;
      accountTotals = new Map(msg.items.map(x => [x.a, x]));
      regroup();
    }
    else if (msg.type === "goto") goTo(msg);
    else if (msg.type === "found") Reader.show(msg.m, msg.header);
    else if (msg.type === "error") $("status-title").textContent = t("indexError", msg.text);
    else if (msg.type === "reset") { addresses.clear(); hist.stale = true; refreshTotals(); regroupSoon(); }
    else if (msg.type === "addresses") {
      const open = new Set(hist.key.split(" "));
      if (msg.items.some(x => open.has(x.a))) hist.stale = true;
      for (const x of msg.items) x.gone ? addresses.delete(x.a) : addresses.set(x.a, x);
      refreshTotals();
      regroupSoon();
    }
  });
  regroup();
})();
