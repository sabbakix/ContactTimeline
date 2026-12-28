"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
require("fake-indexeddb/auto");
for (const f of ["lib", "db", "indexer"]) require(`../ext/${f}.js`);
const { CH, CHIndex, CHIndexer } = globalThis;

// A small Thunderbird: folders with messages, and any write call is an error.
function fakeApi(folders, identities = ["me@x.it", "me2@y.it"]) {
  const lists = new Map();
  let next = 1;
  const page = (rest, size) => {
    const out = { id: null, messages: rest.slice(0, size) };
    if (rest.length > size) { out.id = "l" + next++; lists.set(out.id, [rest.slice(size), size]); }
    return out;
  };
  const api = {
    calls: [], identities_: identities, folders_: folders,
    identities: { list: async () => api.identities_.map(email => ({ email })) },
    accounts: { list: async () => [{ id: "a1", type: "imap" }, { id: "a2", type: "imap" }, { id: "r", type: "rss" }] },
    folders: {
      query: async () => api.folders_,
      getFolderInfo: async id => { const f = api.folders_.find(f => f.id === id); if (f.closed) throw new Error("no summary"); return { totalMessageCount: f.reported ?? f.msgs.length }; }
    },
    messages: {
      query: async q => {
        api.calls.push(q);
        const f = api.folders_.find(f => f.id === q.folderId);
        if (f.broken) throw new Error("broken");
        return page(f.msgs.filter(m => !q.fromDate || m.date > q.fromDate), q.messagesPerPage);
      },
      continueList: async id => page(...lists.get(id))
    }
  };
  return api;
}
const folder = (id, msgs, specialUse = [], accountId = "a1") => ({ id, accountId, path: "/" + id, name: id, specialUse, msgs });
const T0 = Date.UTC(2026, 0, 1);
const msg = (id, author, recipients, day = 0) =>
  ({ headerMessageId: id, author, recipients: [].concat(recipients), ccList: [], bccList: [], subject: id, date: new Date(T0 + day * 86400000) });

let n = 0;
async function setup(folders, opts = {}) {
  const api = fakeApi(folders);
  const index = await CHIndex.open("t" + n++);
  const events = [];
  const clock = { t: T0 + 300 * 86400000 };
  const ix = new CHIndexer(api, index, (type, data) => events.push([type, data]), { pause: 0, now: () => clock.t, ...opts });
  return { api, index, ix, events, clock };
}
const totals = index => Object.fromEntries([...index.addresses].map(([a, x]) => [a, [x.in, x.out]]));

test("addresses are parsed", () => {
  assert.deepEqual(CH.parseAddress('"Rossi, Mario" <Mario@X.it>'), { addr: "mario@x.it", name: "Rossi, Mario" });
  assert.deepEqual(CH.parseAddress("a@b.it"), { addr: "a@b.it", name: "" });
  assert.equal(CH.parseAddress("undisclosed-recipients:;"), null);
});

test("indexes received and sent mail, once for each message", async () => {
  const all = msg("m1", "Mario Rossi <mario@r.it>", "me@x.it", 1);
  const { ix, index, events } = await setup([
    folder("inbox", [all, msg("m2", "Anna <anna@a.it>", ["me@x.it", "mario@r.it"], 2)], ["inbox"]),
    folder("sent", [msg("m3", "me@x.it", ["mario@r.it", "me2@y.it"], 3), msg("m4", "alias@x.it", "anna@a.it", 4)], ["sent"]),
    folder("allmail", [all]),
    folder("trash", [msg("m5", "spam@s.it", "me@x.it")], ["trash"]),
    folder("trash/sub", [msg("m6", "spam@s.it", "me@x.it")]),
    folder("feed", [msg("m7", "feed@s.it", "me@x.it")], [], "r")
  ]);
  await ix.sync();
  assert.deepEqual(totals(index), { "mario@r.it": [1, 1], "anna@a.it": [1, 1] });
  assert.equal(index.addresses.get("mario@r.it").name, "Mario Rossi");
  assert.equal(ix.status().percent, 100);
  assert.ok(events.some(([t, s]) => t === "status" && s.indexing));
});

test("a second start reads nothing again, and new mail only needs the recent part", async () => {
  const inbox = folder("inbox", Array.from({ length: 1200 }, (_, i) => msg("m" + i, `p${i % 7}@r.it`, "me@x.it", i / 10)), ["inbox"]);
  const { ix, api, index } = await setup([inbox]);
  await ix.sync();
  assert.equal(api.calls.length, 1);
  assert.equal([...index.addresses.values()].reduce((s, x) => s + x.in, 0), 1200);
  await ix.sync();
  assert.equal(api.calls.length, 1);
  inbox.msgs.push(msg("new", "new@r.it", "me@x.it", 121));
  await ix.sync();
  assert.equal(api.calls.length, 2);
  assert.ok(api.calls[1].fromDate);
  assert.deepEqual(totals(index)["new@r.it"], [1, 0]);
});

test("an interrupted scan starts again and gives the same totals", async () => {
  const inbox = folder("inbox", Array.from({ length: 900 }, (_, i) => msg("m" + i, "p@r.it", "me@x.it", i)), ["inbox"]);
  const { ix, api, index } = await setup([inbox]);
  const go = api.messages.continueList;
  api.messages.continueList = async () => { throw new Error("stop"); };
  await ix.sync();
  assert.equal(ix.status().failed, 1);
  assert.deepEqual(totals(index), { "p@r.it": [500, 0] });
  api.messages.continueList = go;
  await ix.sync();
  assert.equal(ix.status().failed, 0);
  assert.deepEqual(totals(index), { "p@r.it": [900, 0] });
});

test("moved, deleted and missing mail is followed", async () => {
  const a = msg("m1", "a@r.it", "me@x.it", 1), b = msg("m2", "b@r.it", "me@x.it", 2);
  const inbox = folder("inbox", [a, b], ["inbox"]), arch = folder("arch", []);
  const { ix, api, index, clock } = await setup([inbox, arch]);
  await ix.sync();
  const calls = api.calls.length;
  inbox.msgs = [b]; arch.msgs = [a];
  await ix.arrived({ messages: [{ ...a, folder: arch }] });
  await ix.left({ messages: [{ ...a, folder: inbox }] });
  await ix.sync();
  assert.equal(api.calls.length, calls, "events alone keep the index right");
  assert.deepEqual(totals(index), { "a@r.it": [1, 0], "b@r.it": [1, 0] });
  await ix.left({ messages: [{ ...b, folder: inbox }] });
  inbox.msgs = [];
  assert.deepEqual(totals(index), { "a@r.it": [1, 0] });
  arch.msgs = [];                       // deleted from another device, no event
  clock.t += 3600000;
  await ix.sync();
  assert.deepEqual(totals(index), { "a@r.it": [1, 0] }, "not forgotten at first sight");
  clock.t += 61000;
  await ix.sync();
  assert.deepEqual(totals(index), {});
});

test("folders that look missing or empty while Thunderbird starts lose nothing", async () => {
  const inbox = folder("inbox", [msg("m1", "a@r.it", "me@x.it", 1)], ["inbox"]), arch = folder("arch", [msg("m2", "b@r.it", "me@x.it", 1)]);
  const { ix, api, index, clock } = await setup([inbox, arch]);
  await ix.sync();
  const all = totals(index), msgs = inbox.msgs;
  clock.t += 3600000;
  api.folders_ = [inbox];
  inbox.msgs = [];
  await ix.sync();
  assert.deepEqual(totals(index), all);
  api.folders_ = [inbox, arch];
  inbox.msgs = msgs;
  clock.t += 30000;
  await ix.sync();
  assert.deepEqual(totals(index), all);
  clock.t += 3600000;
  inbox.msgs = [];                      // a later start: suspicion begins again
  await ix.sync();
  assert.deepEqual(totals(index), all);
  api.folders_ = [arch];                // a folder that is really gone
  inbox.msgs = msgs;
  await ix.sync();
  clock.t += 61000;
  await ix.sync();
  assert.deepEqual(totals(index), { "b@r.it": [1, 0] });
});

test("no folders at startup means waiting, not a finished index", async () => {
  const inbox = folder("inbox", [msg("m1", "a@r.it", "me@x.it", 1)], ["inbox"]);
  const { ix, api } = await setup([]);
  await ix.sync();
  assert.equal(ix.status().waiting, true);
  api.folders_ = [inbox];
  await ix.sync();
  assert.equal(ix.status().waiting, false);
  assert.equal(ix.status().total, 1);
});

test("a new account's address stops being a contact", async () => {
  const { ix, api, index } = await setup([folder("inbox", [msg("m1", "me3@z.it", ["a@r.it", "me@x.it"], 1)], ["inbox"])]);
  await ix.sync();
  assert.deepEqual(totals(index), { "me3@z.it": [1, 0] });
  api.identities_.push("me3@z.it");
  await ix.sync();
  assert.deepEqual(totals(index), { "a@r.it": [0, 1] });
});

test("headers not downloaded yet are reported, then added", async () => {
  const inbox = folder("inbox", [msg("m1", "a@r.it", "me@x.it", 1)], ["inbox"]);
  inbox.reported = 3;
  const { ix, api, index, clock } = await setup([inbox]);
  await ix.sync();
  assert.equal(ix.status().missing, 2);
  await ix.sync();
  assert.equal(api.calls.length, 1, "not read again at once");
  inbox.msgs.push(msg("m2", "a@r.it", "me@x.it", 0), msg("m3", "a@r.it", "me@x.it", 0));
  clock.t += 30 * 60000;
  await ix.sync();
  assert.equal(ix.status().missing, 0);
  assert.deepEqual(totals(index), { "a@r.it": [3, 0] });
});

test("a folder Thunderbird cannot read yet is reported, never shown as done", async () => {
  const old = folder("old", [msg("m1", "a@r.it", "me@x.it", 1)]);
  old.closed = true;
  const { ix, api, index } = await setup([old]);
  await ix.sync();
  assert.deepEqual(ix.status().unreadable, ["/old"]);
  assert.equal(api.calls.length, 0);
  old.closed = false;
  await ix.enqueue("old");
  assert.deepEqual(ix.status().unreadable, []);
  assert.deepEqual(totals(index), { "a@r.it": [1, 0] });
});

test("the history of a contact has each message once, newest first, and can be opened", async () => {
  const a = msg("m1", "a@r.it", "me@x.it", 1), b = msg("m2", "me@x.it", ["a@r.it", "a@s.it"], 3), c = msg("m3", "a@s.it", "me@x.it", 2);
  const { ix, api } = await setup([folder("inbox", [a, c, msg("m4", "z@r.it", "me@x.it", 4)], ["inbox"]), folder("arch", [a]), folder("sent", [b], ["sent"])]);
  await ix.sync();
  const h = await ix.history(["a@r.it", "a@s.it"]);
  assert.deepEqual(h.map(x => [x.m, x.out]), [["m2", true], ["m3", false], ["m1", false]]);
  api.messages.query = async q => ({ messages: q.folderId === "arch" && q.headerMessageId === "m1" ? [{ id: 7 }] : [] });
  assert.deepEqual(await ix.find(h[2]), { id: 7 });
  assert.equal(await ix.find(h[0]), null);
  let scans = 0;
  api.messages.query = async () => { scans++; return { messages: [{ id: 8 }] }; };
  api.messages.get = async id => ({ id, headerMessageId: "m1" });
  assert.equal((await ix.find(h[2])).id, 7);
  assert.equal(scans, 0, "the id found before is used again");
  api.messages.get = async () => { throw new Error("gone"); };
  assert.equal((await ix.find(h[2])).id, 8, "a moved message is looked up again");
});

test("the account filter counts only that account's mail", async () => {
  const both = msg("m1", "a@r.it", ["me@x.it", "me2@y.it"], 1);
  const { ix, index } = await setup([folder("in1", [both, msg("m2", "b@r.it", "me@x.it", 2)], ["inbox"]), folder("arch1", [both]),
    folder("in2", [both], ["inbox"], "a2"), folder("sent2", [msg("m3", "me2@y.it", "a@r.it", 3)], ["sent"], "a2")]);
  await ix.sync();
  const one = new Map((await ix.accountTotals("a1")).map(x => [x.a, x]));
  const two = new Map((await ix.accountTotals("a2")).map(x => [x.a, x]));
  const all = CH.groupContacts(index.addresses.values());
  const show = l => l.map(c => [c.name, c.in, c.out]);
  assert.deepEqual(show(all), [["a@r.it", 1, 1], ["b@r.it", 1, 0]]);
  assert.deepEqual(show(CH.limitContacts(all, one)), [["b@r.it", 1, 0], ["a@r.it", 1, 0]]);
  assert.deepEqual(show(CH.limitContacts(all, two)), [["a@r.it", 1, 1]]);
  assert.deepEqual((await ix.history(["a@r.it"], "a1")).map(x => x.m), ["m1"]);
  assert.deepEqual((await ix.history(["a@r.it"])).map(x => x.m), ["m3", "m1"]);
});

test("a message chosen in Thunderbird leads to its contact, indexed or not", async () => {
  const a = msg("m1", "me@x.it", ["a@r.it"], 1);
  const sent = folder("sent", [a], ["sent"]), trash = folder("trash", [], ["trash"]);
  const { ix } = await setup([sent, trash]);
  await ix.sync();
  const known = await ix.locate({ ...a, folder: sent });
  assert.deepEqual([known.addrs, known.item.locs], [["a@r.it"], ["sent"]]);
  const spam = await ix.locate({ ...msg("m9", "S <s@r.it>", "me@x.it", 2), folder: trash });
  assert.deepEqual([spam.addrs, spam.item.locs], [["s@r.it"], ["trash"]]);
});

const A = (a, name, last = 1) => ({ a, name, last, in: 1, out: 0 });
const ids = list => list.map(c => c.addresses.map(x => x.a).sort().join("+")).sort();
test("one person with two addresses is one contact by default", () => {
  assert.deepEqual(ids(CH.groupContacts([A("m@a.it", "Mario Rossi"), A("m@b.it", "Rossi, Mario"), A("i@c.it", "Info"), A("i@d.it", "Info")])),
    ["i@c.it", "i@d.it", "m@a.it+m@b.it"]);
  const book = new Map([["x@a.it", { card: "1", name: "Zoe" }], ["y@b.it", { card: "1", name: "Zoe" }]]);
  assert.deepEqual(ids(CH.groupContacts([A("x@a.it", ""), A("y@b.it", "")], {}, {}, book)), ["x@a.it+y@b.it"]);
});

test("choices made by hand win and can be changed later", () => {
  let k = 0;
  const id = () => "m:" + ++k;
  const list = [A("m@a.it", "Mario Rossi"), A("m@b.it", "Mario Rossi"), A("ditta@c.it", "Ditta")];
  let c = CH.editManual({}, {}, ["m@a.it", "ditta@c.it"], ["m@b.it"], "Mario lavoro", id);
  let g = CH.groupContacts(list, c.manual, c.names);
  assert.deepEqual(ids(g), ["ditta@c.it+m@a.it", "m@b.it"]);
  assert.ok(g.some(x => x.name === "Mario lavoro"));
  c = CH.editManual(c.manual, c.names, ["m@a.it", "m@b.it"], ["ditta@c.it"], "", id);
  g = CH.groupContacts([...list, A("m@new.it", "Mario Rossi")], c.manual, c.names);
  assert.deepEqual(ids(g), ["ditta@c.it", "m@a.it+m@b.it+m@new.it"]);
  assert.deepEqual(c.names, {});
});

test("time left and vCards", () => {
  const e = new CH.Eta();
  e.add(0, 0); assert.equal(e.remaining(100), null);
  e.add(10000, 100); assert.equal(e.remaining(600), 60000);
  const it = texts("it"), en = texts("en_US");
  assert.equal(CH.formatDuration(119.6 * 60000, it.t, it.tn), "circa 2 ore");
  assert.equal(CH.formatDuration(65 * 60000, it.t, it.tn), "circa 1 ora e 5 minuti");
  assert.equal(CH.formatDuration(65 * 60000, en.t, en.tn), "about 1 hour and 5 minutes");
  assert.equal(CH.formatDuration(1000, en.t, en.tn), "less than a minute");
  assert.deepEqual(CH.parseVCard('BEGIN:VCARD\r\nFN:Rossi\\, M\r\nEMAIL;PREF=1:A@b.it\r\nitem1.EMAIL;TYPE="x:y":c@d.it\r\nEND:VCARD'),
    { name: "Rossi, M", emails: ["a@b.it", "c@d.it"] });
});

test("the reader picks the richest text, inline images and no attachments", () => {
  const text = (contentType, body, more) => ({ contentType, body, ...more });
  const mail = { contentType: "message/rfc822", parts: [{ contentType: "multipart/mixed", parts: [
    { contentType: "multipart/alternative", parts: [text("text/plain", "p"),
      { contentType: "multipart/related", parts: [text("text/html", "<b>h</b>"),
        { contentType: "image/png", partName: "1.1.2.2", headers: { "content-id": ["<logo@x>"] } }] }] },
    text("text/plain", "attached", { name: "a.txt" }),
    { contentType: "message/rfc822", parts: [text("text/plain", "forwarded")] }] }] };
  assert.deepEqual(CH.readBody(mail), { blocks: [{ html: true, text: "<b>h</b>" }], images: [{ cid: "logo@x", partName: "1.1.2.2", type: "image/png" }] });
  assert.deepEqual(CH.readBody({ contentType: "message/rfc822", parts: [text("text/plain", "ciao")] }).blocks, [{ html: false, text: "ciao" }]);
});

const fs = require("node:fs"), path = require("node:path");
const EXT = path.join(__dirname, "../ext");
function texts(locale) {
  const all = JSON.parse(fs.readFileSync(path.join(EXT, "_locales", locale, "messages.json"), "utf8"));
  const t = (key, ...v) => all[key].message.replace(/\$(\d)/g, (_, i) => v[i - 1]);
  return { all, t, tn: (key, n, ...v) => t(`${key}_${n === 1 ? "one" : "other"}`, n, ...v) };
}
test("both languages have every text, with the same values in it", () => {
  const en = texts("en_US").all, it = texts("it").all;
  assert.deepEqual(Object.keys(it), Object.keys(en));
  const values = m => [...new Set(m.message.match(/\$\d/g))].sort().join();
  for (const k of Object.keys(en)) if (!k.endsWith("_one")) assert.equal(values(it[k]), values(en[k]), k);
  // Every key named in the code exists, and every key is used.
  const code = ["view.js", "reader.js", "lib.js", "i18n.js", "background.js", "view.html", "manifest.json"].map(f => fs.readFileSync(path.join(EXT, f), "utf8")).join("\n");
  for (const [, k] of code.matchAll(/\bt\("(\w+)"/g)) assert.ok(en[k], k);
  for (const [, k] of code.matchAll(/\btn\("(\w+)"/g)) assert.ok(en[k + "_one"] && en[k + "_other"], k);
  for (const [, k] of code.matchAll(/data-t(?:-\w+)?="(\w+)"/g)) assert.ok(en[k], k);
  for (const k of Object.keys(en)) assert.match(code, new RegExp(`\\b${k.replace(/_(one|other)$/, "")}\\b`), k);
});
