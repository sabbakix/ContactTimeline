"use strict";
// Keeps the local index in step with Thunderbird. It only ever reads mail.
(function (root) {
  const DAY = 86400000;

  class Indexer {
    constructor(api, index, emit, { pause = 15, retryFullMs = 600000, confirmMs = 60000, now = Date.now } = {}) {
      Object.assign(this, { api, index, emit, pause, retryFullMs, confirmMs, now });
      this.own = new Set();
      this.accountNames = new Map();
      this.ids = new Map();       // Message-ID -> Thunderbird's id, valid until it closes
      this.live = new Map();      // folder id -> folder to index
      this.totals = new Map();    // folder id -> messages Thunderbird reports
      this.failed = new Set();
      this.unreadable = new Set(); // Thunderbird has no summary file: it must open them first
      this.suspects = new Map();   // folder id -> when its mail first seemed to be gone
      this.queue = [];
      this.current = null;        // { id, scanned }
      this.chain = Promise.resolve();
      this.eta = new CH.Eta();
      this.work = 0;
      this.running = false;
      this.starting = true;       // Thunderbird may not have its folders ready yet
      this.timers = new Map();
    }

    // One index operation at a time.
    serial(fn) {
      const p = this.chain.then(fn);
      this.chain = p.catch(e => console.error("Contact Timeline:", e));
      return p;
    }

    async refreshOwn() {
      const identities = await this.api.identities.list();
      const own = new Set(identities.map(i => (i.email || "").trim().toLowerCase()).filter(Boolean));
      const key = [...own].sort().join();
      const before = await this.index.getMeta("own");
      this.own = own;
      if (before !== undefined && before !== key) {
        await this.index.reclassify(own);
        this.emit("reset");
      }
      if (before !== key) await this.index.setMeta("own", key);
    }

    // Compares every folder with the index and queues those that differ.
    async sync() {
      await this.serial(async () => {
        await this.refreshOwn();
        const accounts = await this.api.accounts.list(false);
        this.accountNames = new Map(accounts.map(a => [a.id, a.name]));
        const types = new Map(accounts.map(a => [a.id, a.type]));
        const folders = CH.selectFolders(await this.api.folders.query({}), types);
        this.live = new Map(folders.map(f => [f.id, f]));
        for (const id of [...this.index.folders.keys()]) {
          if (this.live.has(id)) continue;
          if (this.reallyGone(id)) this.changed((await this.index.removeFolder(id)).changes);
          else this.syncLater();
        }
        for (const id of [...this.totals.keys()]) if (!this.live.has(id)) { this.totals.delete(id); this.unreadable.delete(id); this.failed.delete(id); }
        for (const f of folders) {
          const total = await this.readTotal(f.id);
          if (!this.unreadable.has(f.id) && total === this.index.folders.get(f.id)?.total) this.suspects.delete(f.id);
        }
        const rank = f => (f.specialUse || []).includes("inbox") ? 0 : (f.specialUse || []).includes("sent") ? 1 : 2;
        this.queue = folders.filter(f => this.isStale(f.id)).sort((a, b) => rank(a) - rank(b)).map(f => f.id);
      });
      this.progress();
      return this.run();
    }

    // While Thunderbird starts, folders can look missing or empty for a while. Mail is
    // forgotten only if it is still gone at a second look, some time later.
    reallyGone(id) {
      if (!this.suspects.has(id)) this.suspects.set(id, this.now());
      if (this.now() - this.suspects.get(id) < this.confirmMs) return false;
      this.suspects.delete(id);
      return true;
    }
    syncLater() {
      clearTimeout(this.syncTimer);
      this.syncTimer = setTimeout(() => this.sync().catch(e => console.error("Contact Timeline:", e)), this.confirmMs + 1000);
      this.syncTimer.unref?.();
    }

    async readTotal(id) {
      try {
        const info = await this.api.folders.getFolderInfo(id);
        this.totals.set(id, Math.max(0, info.totalMessageCount || 0));
        this.unreadable.delete(id);
      } catch {
        this.totals.set(id, this.index.folders.get(id)?.total || 0);
        this.unreadable.add(id);
      }
      return this.totals.get(id);
    }

    isStale(id) {
      if (this.unreadable.has(id)) return false;
      const s = this.index.folders.get(id);
      // listed < total: Thunderbird had not downloaded all the headers yet.
      // Such folders are checked again, less and less often (s.wait).
      return !s?.done || s.total !== this.totals.get(id) || (s.listed < s.total && this.now() - s.lastFull >= s.wait);
    }

    async run() {
      if (this.running) return;
      this.running = true;
      try {
        while (this.queue.length) {
          const id = this.queue.shift();
          await this.serial(() => this.process(id)).then(
            () => this.failed.delete(id),
            e => { this.failed.add(id); console.error("Contact Timeline: error in folder", id, e); });
          this.current = null;
          this.progress();
        }
      } finally {
        this.running = false;
        this.eta = new CH.Eta();
        this.progress();
      }
    }

    async process(id) {
      const folder = this.live.get(id);
      if (!folder) return;
      const state = this.index.folders.get(id);
      const total = await this.readTotal(id);
      if (this.unreadable.has(id)) return;
      if (state?.done && state.total !== total && total > state.total) {
        // Usually only new mail: read the recent part first.
        const { added, maxDate, listed } = await this.scan(folder, state.maxDate - 2 * DAY);
        if (state.total + added === total) {
          this.suspects.delete(id);
          await this.index.saveFolder({ ...state, total, listed: state.listed + added,
            maxDate: listed ? Math.max(state.maxDate, maxDate) : state.maxDate });
          return;
        }
      } else if (state?.done && !this.isStale(id)) return;

      if (state?.done && !this.suspects.has(id) && this.now() - state.lastFull < this.retryFullMs) {
        this.later(id, this.retryFullMs);
        return;
      }
      this.current = { id, scanned: 0 };
      const seen = new Set();
      const { maxDate, listed } = await this.scan(folder, null, seen);
      if (state?.done && listed < state.listed / 2) {
        if (!this.reallyGone(id)) return this.syncLater();
      } else this.suspects.delete(id);
      this.changed((await this.index.removeMissing(id, seen)).changes);
      const end = await this.readTotal(id);
      const wait = state?.done && state.listed === listed ? Math.min(state.wait * 2, DAY) : 20 * 60000;
      await this.index.saveFolder({ id, accountId: folder.accountId, done: true, maxDate, listed, wait,
        total: listed === end ? end : total, lastFull: this.now() });
    }

    async scan(folder, fromDate, seen) {
      const query = { folderId: folder.id, messagesPerPage: 500, autoPaginationTimeout: 0 };
      if (fromDate) query.fromDate = new Date(fromDate);
      let page = await this.api.messages.query(query);
      let added = 0, maxDate = 0, listed = 0;
      for (;;) {
        const r = await this.index.addMessages(folder, page.messages, this.own);
        added += r.added;
        listed += page.messages.length;
        if (seen) r.mids.forEach(m => seen.add(m));
        // A wrong date in the future must not hide the mail that comes later.
        for (const h of page.messages) maxDate = Math.max(maxDate, Math.min(+new Date(h.date) || 0, this.now()));
        this.changed(r.changes);
        if (this.current) {
          this.current.scanned = listed;
          this.work += page.messages.length;
          this.eta.add(this.now(), this.work);
          this.progress();
        }
        if (!page.id) break;
        if (this.pause) await new Promise(ok => setTimeout(ok, this.pause));
        page = await this.api.messages.continueList(page.id);
      }
      return { added, maxDate, listed };
    }

    changed(changes) { if (changes.length) this.emit("addresses", changes); }

    status() {
      let total = 0, done = 0, first = false, missing = 0, missingFolders = 0;
      for (const [id, n] of this.totals) {
        total += n;
        const s = this.index.folders.get(id);
        if (this.failed.has(id) || this.unreadable.has(id)) done += n;
        else if (s?.done) {
          done += n;
          if (s.listed < s.total) { missing += s.total - s.listed; missingFolders++; }
        } else {
          first = true;
          if (this.current?.id === id) done += Math.min(this.current.scanned, n);
        }
      }
      const folder = this.current && this.live.get(this.current.id);
      const used = new Set([...this.live.values()].map(f => f.accountId));
      const accounts = [...this.accountNames].filter(([id]) => used.has(id)).map(([id, name]) => ({ id, name }));
      return { accounts, waiting: this.starting && total === 0, indexing: first && this.running, updating: this.running, done, total, missing, missingFolders,
        failed: this.failed.size, unreadable: [...this.unreadable].map(id => this.live.get(id)?.path).filter(Boolean), folder: folder?.name || "",
        percent: total ? Math.min(first ? 99 : 100, Math.floor(done * 100 / total)) : (first ? 0 : 100),
        remaining: first ? this.eta.remaining(total - done) : 0 };
    }
    progress() { this.emit("status", this.status()); }

    // --- live changes -----------------------------------------------------
    later(id, ms) {
      clearTimeout(this.timers.get(id));
      this.timers.set(id, setTimeout(() => { this.timers.delete(id); this.enqueue(id); }, ms));
    }
    folderChanged(folder, ms = 2000) { if (this.live.has(folder.id)) this.later(folder.id, ms); }
    async enqueue(id) {
      if (!this.live.has(id)) return;
      if (!this.queue.includes(id)) this.queue.push(id);
      return this.run();
    }

    async collect(list) {
      const byFolder = new Map();
      for (let page = list; ; page = await this.api.messages.continueList(page.id)) {
        for (const h of page.messages) {
          const id = h.folder?.id;
          if (!id) continue;
          if (!byFolder.has(id)) byFolder.set(id, []);
          byFolder.get(id).push(h);
        }
        if (!page.id) return byFolder;
      }
    }
    // Folders not scanned yet are left alone: their scan will see the final state.
    async arrived(list) {
      const byFolder = await this.collect(list);
      return this.serial(async () => {
        for (const [id, headers] of byFolder) {
          const state = this.index.folders.get(id);
          if (!this.live.has(id) || !state?.done) continue;
          const { added, changes } = await this.index.addMessages(this.live.get(id), headers, this.own);
          await this.index.saveFolder({ ...state, total: state.total + added, listed: state.listed + added });
          this.changed(changes);
        }
      });
    }
    async left(list) {
      const byFolder = await this.collect(list);
      return this.serial(async () => {
        for (const [id, headers] of byFolder) {
          const state = this.index.folders.get(id);
          if (!state?.done) continue;
          const { removed, changes } = await this.index.removeMessages(id, headers.map(h => h.headerMessageId));
          await this.index.saveFolder({ ...state, total: state.total - removed, listed: state.listed - removed });
          this.changed(changes);
        }
      });
    }

    // --- history of a contact ---------------------------------------------
    accountOf(folderId) { return this.live.get(folderId)?.accountId || this.index.folders.get(folderId)?.accountId; }
    accountTotals(accountId) {
      const ids = new Set([...this.live.keys(), ...this.index.folders.keys()]);
      return this.index.totalsIn([...ids].filter(id => this.accountOf(id) === accountId));
    }
    async history(addrs, accountId) {
      const wanted = new Set(addrs);
      return (await this.index.history(addrs)).flatMap(r => {
        const accountIds = [...new Set(r.locs.map(l => this.accountOf(l)))];
        if (accountId && !accountIds.includes(accountId)) return [];
        return { m: r.m, d: r.d, s: r.s, out: r.out, locs: r.locs,
          with: r.addrs.filter(a => wanted.has(a)).join(", "),
          account: accountIds.map(id => this.accountNames.get(id)).filter(Boolean).join(", ") };
      });
    }
    // What the view needs to show a message chosen elsewhere in Thunderbird. The message may
    // not be in the index: it is in a folder left out, or has not been read yet.
    async locate(h) {
      const rec = h.headerMessageId && await this.index.message(h.headerMessageId);
      const folderId = h.folder?.id;
      if (h.headerMessageId) this.ids.set(h.headerMessageId, h.id);
      const item = { m: h.headerMessageId, d: +new Date(h.date) || 0, s: h.subject || "",
        locs: [...new Set([folderId, ...(rec?.locs || [])])].filter(Boolean) };
      if (rec) return { item, addrs: rec.addrs };
      const to = [...(h.recipients || []), ...(h.ccList || []), ...(h.bccList || [])].map(CH.parseAddress).filter(Boolean).map(x => x.addr);
      const inSent = (h.folder?.specialUse || []).includes("sent");
      return { item, addrs: CH.classify(CH.parseAddress(h.author)?.addr || "", to, inSent, this.own).addrs };
    }
    // Looks only in the folders where the message was seen: a search everywhere is slow.
    async find({ m, d, s, locs }) {
      // Finding a message reads its whole folder, so the ids found are kept.
      const known = this.ids.get(m);
      if (known !== undefined) {
        try {
          const h = await this.api.messages.get(known);
          if (h.headerMessageId === m) return h;
        } catch { /* moved or deleted: look again */ }
        this.ids.delete(m);
      }
      for (const folderId of locs) {
        const query = m.startsWith("?")
          ? { folderId, subject: s, fromDate: new Date(d - 1000), toDate: new Date(d + 1000) }
          : { folderId, headerMessageId: m };
        let page;
        try { page = await this.api.messages.query(query); } catch { continue; }
        if (page.id) this.api.messages.abortList(page.id).catch(() => {});
        if (!page.messages.length) continue;
        if (this.ids.size > 5000) this.ids.clear();
        this.ids.set(m, page.messages[0].id);
        return page.messages[0];
      }
      return null;
    }

    async rebuild() {
      await this.serial(async () => { this.failed.clear(); await this.index.clear(); });
      this.emit("reset");
      return this.sync();
    }
  }
  root.CHIndexer = Indexer;
})(globalThis);
