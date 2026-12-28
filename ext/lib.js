"use strict";
// Pure logic: no Thunderbird API, no storage.
(function (root) {
  const EXCLUDED_USES = ["trash", "junk", "drafts", "templates", "outbox"];

  function parseAddress(text) {
    if (!text) return null;
    const match = /^(.*)<([^<>]*)>\s*$/s.exec(text);
    const addr = (match ? match[2] : text).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(addr)) return null;
    let name = match ? match[1].trim() : "";
    name = name.replace(/^"(.*)"$/s, "$1").replace(/\\(.)/g, "$1").trim();
    if (name.toLowerCase() === addr) name = "";
    return { addr, name };
  }

  // Decides whether a message is sent, and which addresses it was exchanged with.
  function classify(from, to, inSentFolder, own) {
    const out = inSentFolder || own.has(from);
    if (!out) return { out, addrs: from ? [from] : [] };
    const all = [...new Set(to)];
    const others = all.filter(a => !own.has(a));
    return { out, addrs: others.length ? others : all };
  }

  function selectFolders(folders, accountTypes) {
    const skipped = folders.filter(f => (f.specialUse || []).some(u => EXCLUDED_USES.includes(u)));
    return folders.filter(f => {
      if (f.isRoot || f.isVirtual || f.isUnified || f.isTag || !f.id) return false;
      if (!accountTypes.has(f.accountId)) return false;
      if (["nntp", "rss"].includes(accountTypes.get(f.accountId))) return false;
      return !skipped.some(s => s.accountId === f.accountId &&
        (s.path === f.path || f.path.startsWith(s.path + "/")));
    });
  }

  // Only full names ("Mario Rossi") join addresses; "Info" or "Mario" would mix strangers.
  function nameKey(name) {
    const words = (name || "").toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}'’.-]+/gu) || [];
    if (words.length < 2 || name.includes("@")) return null;
    return words.sort().join(" ");
  }

  /*
   * addresses: iterable of { a, name, last, in, out }
   * manual:    { address: groupId }  choices made by the user, which always win
   * names:     { groupId: name }
   * book:      Map address -> { card, name }  from the address books
   */
  function groupContacts(addresses, manual = {}, names = {}, book = new Map()) {
    const parent = new Map();
    const find = k => {
      let r = k;
      while (parent.get(r) !== r) r = parent.get(r);
      while (parent.get(k) !== r) { const n = parent.get(k); parent.set(k, r); k = n; }
      return r;
    };
    const add = k => { if (!parent.has(k)) parent.set(k, k); };
    const join = (a, b) => { add(a); add(b); parent.set(find(a), find(b)); };
    const list = [...addresses];
    const keysOf = item => {
      const card = book.get(item.a);
      const keys = [];
      if (card) keys.push("c:" + card.card);
      const byName = nameKey(card?.name || item.name);
      if (byName) keys.push("n:" + byName);
      return keys;
    };

    for (const item of list) {
      if (manual[item.a]) continue;
      add("a:" + item.a);
      for (const k of keysOf(item)) join("a:" + item.a, k);
    }
    // An automatic set follows a hand-made contact only if exactly one matches.
    const claims = new Map();
    for (const item of list) {
      if (!manual[item.a]) continue;
      for (const k of keysOf(item)) {
        if (!parent.has(k)) continue;
        const r = find(k);
        if (!claims.has(r)) claims.set(r, new Set());
        claims.get(r).add(manual[item.a]);
      }
    }
    const groups = new Map();
    for (const item of list) {
      let id = manual[item.a];
      if (!id) {
        const r = find("a:" + item.a);
        const claim = claims.get(r);
        id = claim?.size === 1 ? [...claim][0] : r;
      }
      let g = groups.get(id);
      if (!g) groups.set(id, g = { id, addresses: [], last: 0, in: 0, out: 0 });
      g.addresses.push(item);
      g.last = Math.max(g.last, item.last);
      g.in += item.in;
      g.out += item.out;
    }
    const result = [...groups.values()];
    for (const g of result) {
      g.addresses.sort((x, y) => y.last - x.last);
      const card = g.addresses.map(x => book.get(x.a)?.name).find(Boolean);
      g.name = names[g.id] || card || g.addresses.map(x => x.name).find(Boolean) || g.addresses[0].a;
      g.manual = g.addresses.some(x => manual[x.a]);
    }
    return result.sort((x, y) => y.last - x.last || x.name.localeCompare(y.name));
  }

  // Keeps the contacts that appear in `totals` (address -> { in, out, last } of one account).
  function limitContacts(contacts, totals) {
    const result = [];
    for (const c of contacts) {
      const own = c.addresses.map(x => totals.get(x.a)).filter(Boolean);
      if (own.length) result.push({ ...c, last: Math.max(...own.map(x => x.last)),
        in: own.reduce((n, x) => n + x.in, 0), out: own.reduce((n, x) => n + x.out, 0) });
    }
    return result.sort((x, y) => y.last - x.last || x.name.localeCompare(y.name));
  }

  // together: addresses of one contact. apart: addresses that each become a contact.
  function editManual(manual, names, together, apart, name, newId) {
    const m = { ...manual };
    const n = { ...names };
    for (const a of [...together, ...apart]) delete m[a];
    const id = newId();
    for (const a of together) m[a] = id;
    for (const a of apart) m[a] = newId();
    if (name) n[id] = name;
    const used = new Set(Object.values(m));
    for (const k of Object.keys(n)) if (!used.has(k)) delete n[k];
    return { manual: m, names: n };
  }

  // Remaining time from the speed of about the last minute.
  class Eta {
    constructor(windowMs = 60000) { this.windowMs = windowMs; this.samples = []; }
    add(time, done) {
      this.samples.push([time, done]);
      while (this.samples.length > 2 && time - this.samples[1][0] > this.windowMs) this.samples.shift();
    }
    remaining(left) {
      if (left <= 0) return 0;
      if (this.samples.length < 2) return null;
      const [t0, d0] = this.samples[0];
      const [t1, d1] = this.samples[this.samples.length - 1];
      if (t1 - t0 < 3000 || d1 <= d0) return null;
      return left * (t1 - t0) / (d1 - d0);
    }
  }

  // t and tn give the texts (see i18n.js).
  function formatDuration(ms, t, tn) {
    const min = Math.round(ms / 60000);
    if (min < 1) return t("underMinute");
    if (min < 60) return tn("aboutMinutes", min);
    const h = Math.floor(min / 60), m = Math.round((min % 60) / 5) * 5;
    const hours = m === 60 ? h + 1 : h;
    const text = tn("aboutHours", hours);
    return m && m !== 60 ? t("hoursAndMinutes", text, m) : text;
  }

  function parseVCard(vcard) {
    const lines = (vcard || "").replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
    const emails = [];
    let name = "";
    for (const line of lines) {
      const m = /^(?:[\w-]+\.)?(EMAIL|FN)((?:;(?:"[^"]*"|[^":])*)?):(.*)$/i.exec(line);
      if (!m) continue;
      const value = m[3].replace(/\\([,;\\])/g, "$1").trim();
      if (m[1].toUpperCase() === "FN") name ||= value;
      else if (value.includes("@")) emails.push(value.toLowerCase());
    }
    return { name, emails };
  }

  // Collects what a reader shows from messages.getFull(): body blocks and inline images.
  function readBody(root) {
    const blocks = [], images = [];
    const header = (p, n) => p.headers?.[n]?.[0] || "";
    const walk = (p, top) => {
      const type = (p.contentType || "").toLowerCase();
      const attached = /^attachment/i.test(header(p, "content-disposition"));
      if (type.startsWith("image/")) {
        const cid = header(p, "content-id").replace(/^<|>$/g, "").trim();
        if (cid) images.push({ cid, partName: p.partName, type });
      } else if (type === "multipart/alternative") {
        // The last version is the richest one that the sender offers.
        const parts = p.parts || [];
        const has = (x, t) => x.contentType?.toLowerCase() === t || (x.parts || []).some(y => has(y, t));
        const best = [...parts].reverse().find(x => has(x, "text/html")) || parts.find(x => has(x, "text/plain"));
        if (best) walk(best);
      } else if ((type === "text/html" || type === "text/plain") && !attached && !p.name) {
        if (p.body) blocks.push({ html: type === "text/html", text: p.body });
      } else if (top || type.startsWith("multipart/")) (p.parts || []).forEach(x => walk(x));
    };
    walk(root, true);
    return { blocks, images };
  }

  root.CH = { readBody, parseAddress, classify, selectFolders, nameKey, groupContacts, limitContacts, editManual, Eta, formatDuration, parseVCard };
})(globalThis);
