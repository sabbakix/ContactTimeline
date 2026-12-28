"use strict";
/*
 * Local index (IndexedDB).
 * messages:  { m: Message-ID, d: date, s: subject, f: sender, fn: sender name, t: recipients,
 *              sl: seen in a Sent folder, out, addrs: contacts, locs: folder ids }
 *            A message that is in several folders is one record with several locs.
 * addresses: { a, name, nr: name comes from a received message, nd: its date, last, in, out }
 * folders:   { id, accountId, total, listed, done, maxDate, lastFull, wait }
 */
(function (root) {
  const req = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const finished = tx => new Promise((ok, no) => {
    tx.oncomplete = () => ok();
    tx.onabort = tx.onerror = () => no(tx.error || new Error("transaction aborted"));
  });

  class Index {
    static async open(name = "contact-timeline") {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => {
        const messages = r.result.createObjectStore("messages", { keyPath: "m" });
        messages.createIndex("addrs", "addrs", { multiEntry: true });
        messages.createIndex("locs", "locs", { multiEntry: true });
        r.result.createObjectStore("addresses", { keyPath: "a" });
        r.result.createObjectStore("folders", { keyPath: "id" });
        r.result.createObjectStore("meta");
      };
      const self = new Index();
      self.db = await req(r);
      await self.load();
      return self;
    }

    async load() {
      const tx = this.db.transaction(["addresses", "folders"]);
      const [addresses, folders] = await Promise.all([
        req(tx.objectStore("addresses").getAll()), req(tx.objectStore("folders").getAll())]);
      this.addresses = new Map(addresses.map(x => [x.a, x]));
      this.folders = new Map(folders.map(x => [x.id, x]));
    }

    getMeta(key) { return req(this.db.transaction("meta").objectStore("meta").get(key)); }
    async setMeta(key, value) {
      const tx = this.db.transaction("meta", "readwrite");
      tx.objectStore("meta").put(value, key);
      await finished(tx);
    }
    async saveFolder(state) {
      const tx = this.db.transaction("folders", "readwrite");
      tx.objectStore("folders").put(state);
      await finished(tx);
      this.folders.set(state.id, state);
    }

    message(m) { return req(this.db.transaction("messages").objectStore("messages").get(m)); }

    // Every message exchanged with any of the addresses, newest first.
    async history(addrs) {
      const index = this.db.transaction("messages").objectStore("messages").index("addrs");
      const lists = await Promise.all(addrs.map(a => req(index.getAll(a))));
      const byId = new Map(lists.flat().map(r => [r.m, r]));
      return [...byId.values()].sort((x, y) => y.d - x.d);
    }

    // Totals for each address, only from the messages in the given folders.
    async totalsIn(folderIds) {
      const seen = new Set(), totals = new Map();
      for (const id of folderIds) {
        const recs = await req(this.db.transaction("messages").objectStore("messages").index("locs").getAll(id));
        for (const r of recs) {
          if (seen.has(r.m)) continue;
          seen.add(r.m);
          for (const a of r.addrs) {
            const x = totals.get(a) || { a, in: 0, out: 0, last: 0 };
            r.out ? x.out++ : x.in++;
            x.last = Math.max(x.last, r.d);
            totals.set(a, x);
          }
        }
      }
      return [...totals.values()];
    }

    // Counts one message into the address totals held in `staged`.
    _count(staged, rec, names) {
      for (const a of rec.addrs) {
        const x = staged.get(a) || { ...(this.addresses.get(a) || { a, name: "", nr: false, nd: 0, last: 0, in: 0, out: 0 }) };
        rec.out ? x.out++ : x.in++;
        x.last = Math.max(x.last, rec.d);
        const name = names?.get(a);
        if (name && (!x.name || (!rec.out && !x.nr) || (rec.out !== x.nr && rec.d >= x.nd))) {
          x.name = name; x.nr = !rec.out; x.nd = rec.d;
        }
        staged.set(a, x);
      }
    }

    // Recomputes totals from the stored messages, after a removal or a change.
    async _recount(tx, staged, affected) {
      const index = tx.objectStore("messages").index("addrs");
      for (const a of affected) {
        const recs = await req(index.getAll(a));
        const old = staged.get(a) || this.addresses.get(a);
        const x = { a, name: old?.name || "", nr: old?.nr || false, nd: old?.nd || 0, last: 0, in: 0, out: 0 };
        for (const r of recs) { r.out ? x.out++ : x.in++; x.last = Math.max(x.last, r.d); }
        staged.set(a, recs.length ? x : null);
      }
    }

    async _commit(tx, staged) {
      const store = tx.objectStore("addresses");
      for (const [a, x] of staged) x ? store.put(x) : store.delete(a);
      await finished(tx);
      for (const [a, x] of staged) x ? this.addresses.set(a, x) : this.addresses.delete(a);
      return [...staged].map(([a, x]) => x || { a, gone: true });
    }

    // Returns how many messages were new in this folder, and the changed addresses.
    async addMessages(folder, headers, own) {
      const tx = this.db.transaction(["messages", "addresses"], "readwrite");
      const store = tx.objectStore("messages");
      const inSent = (folder.specialUse || []).includes("sent");
      const items = headers.map(h => {
        const from = CH.parseAddress(h.author);
        const to = [...(h.recipients || []), ...(h.ccList || []), ...(h.bccList || [])].map(CH.parseAddress).filter(Boolean);
        const d = +new Date(h.date) || 0;
        return { h, from, to, d, m: h.headerMessageId || `?${folder.id}|${d}|${h.author}|${h.subject}` };
      });
      const known = new Map();
      await Promise.all(items.map(async i => { const r = await req(store.get(i.m)); if (r) known.set(i.m, r); }));

      const staged = new Map(), affected = new Set(), mids = [];
      let added = 0;
      for (const { h, from, to, d, m } of items) {
        mids.push(m);
        const old = known.get(m);
        const sl = inSent || !!old?.sl;
        const f = from?.addr || "", t = [...new Set(to.map(x => x.addr))];
        const { out, addrs } = CH.classify(f, t, sl, own);
        const isNewHere = !old?.locs.includes(folder.id);
        if (isNewHere) added++;
        const changed = !!old && (old.out !== out || old.addrs.join() !== addrs.join());
        if (old && !isNewHere && !changed) continue;
        const rec = { m, d, s: h.subject || "", f, fn: from?.name || "", t, sl, out, addrs,
          locs: isNewHere ? [...(old?.locs || []), folder.id] : old.locs };
        store.put(rec);
        known.set(m, rec);
        if (!old) {
          const names = new Map(to.filter(x => x.name).map(x => [x.addr, x.name]));
          if (!out && from?.name) names.set(f, from.name);
          this._count(staged, rec, names);
        } else if (changed) {
          for (const a of [...old.addrs, ...addrs]) affected.add(a);
        }
      }
      await this._recount(tx, staged, affected);
      return { added, mids, changes: await this._commit(tx, staged) };
    }

    // Removes the given messages from a folder; a message left in no folder is dropped.
    async _removeFrom(folderId, mids) {
      const changes = [];
      let removed = 0;
      for (let i = 0; i < mids.length; i += 500) {
        const tx = this.db.transaction(["messages", "addresses"], "readwrite");
        const store = tx.objectStore("messages");
        const affected = new Set(), staged = new Map();
        for (const m of mids.slice(i, i + 500)) {
          const rec = await req(store.get(m));
          if (!rec?.locs.includes(folderId)) continue;
          removed++;
          rec.locs = rec.locs.filter(l => l !== folderId);
          if (rec.locs.length) store.put(rec);
          else { store.delete(m); rec.addrs.forEach(a => affected.add(a)); }
        }
        await this._recount(tx, staged, affected);
        changes.push(...await this._commit(tx, staged));
      }
      return { removed, changes };
    }
    removeMessages(folderId, mids) { return this._removeFrom(folderId, mids); }

    // After a complete scan: forgets the messages that are no longer in the folder.
    async removeMissing(folderId, seen) {
      const keys = await req(this.db.transaction("messages").objectStore("messages").index("locs").getAllKeys(folderId));
      return this._removeFrom(folderId, keys.filter(k => !seen.has(k)));
    }
    async removeFolder(folderId) {
      const result = await this.removeMissing(folderId, new Set());
      const tx = this.db.transaction("folders", "readwrite");
      tx.objectStore("folders").delete(folderId);
      await finished(tx);
      this.folders.delete(folderId);
      return result;
    }

    // Applies a new list of own addresses to the messages already indexed.
    async reclassify(own) {
      const totals = new Map();
      let after = null;
      for (;;) {
        const tx = this.db.transaction("messages", "readwrite");
        const store = tx.objectStore("messages");
        const recs = await req(store.getAll(after === null ? null : IDBKeyRange.lowerBound(after, true), 1000));
        for (const rec of recs) {
          const { out, addrs } = CH.classify(rec.f, rec.t, rec.sl, own);
          if (out !== rec.out || addrs.join() !== rec.addrs.join()) store.put(Object.assign(rec, { out, addrs }));
          for (const a of addrs) {
            const old = this.addresses.get(a);
            const x = totals.get(a) || { a, name: old?.name || (a === rec.f ? rec.fn : ""), nr: old?.nr || false, nd: old?.nd || 0, last: 0, in: 0, out: 0 };
            out ? x.out++ : x.in++;
            x.last = Math.max(x.last, rec.d);
            totals.set(a, x);
          }
        }
        await finished(tx);
        if (recs.length < 1000) break;
        after = recs[recs.length - 1].m;
      }
      const tx = this.db.transaction("addresses", "readwrite");
      tx.objectStore("addresses").clear();
      for (const x of totals.values()) tx.objectStore("addresses").put(x);
      await finished(tx);
      this.addresses = totals;
    }

    async clear() {
      const tx = this.db.transaction(["messages", "addresses", "folders", "meta"], "readwrite");
      for (const s of ["messages", "addresses", "folders", "meta"]) tx.objectStore(s).clear();
      await finished(tx);
      this.addresses = new Map();
      this.folders = new Map();
    }
  }
  root.CHIndex = Index;
})(globalThis);
