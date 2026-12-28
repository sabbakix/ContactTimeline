"use strict";
// Side panel with one email. The content comes from strangers, so it is cleaned, shown in a
// frame where no script can run, and nothing in it can be loaded from the network.
const Reader = (() => {
  const box = () => document.getElementById("reader");
  const make = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  let wanted = "", back = null, waiting = 0;

  function frame(open) {
    box().hidden = !open;
    document.getElementById("split").hidden = !open;
    document.body.classList.toggle("reading", open);
    window.dispatchEvent(new Event("resize"));
  }
  function close() {
    if (box().hidden) return;
    wanted = "";
    clearTimeout(waiting);
    box().replaceChildren();
    frame(false);
    if (back?.isConnected) back.focus();
  }
  function top(subject, buttons = []) {
    const bar = make("div", "reader-top"), x = make("button", "", "✕");
    x.title = t("close");
    x.setAttribute("aria-label", t("closeEmail"));
    x.addEventListener("click", close);
    bar.append(make("h2", "", subject || t("noSubject")), ...buttons, x);
    return bar;
  }
  // Returns false if this email is already open. The previous email stays visible for a
  // moment, so that moving quickly through the list does not flicker.
  function open(item) {
    if (wanted === item.m && !box().hidden) return false;
    wanted = item.m;
    back = document.getElementById("mails");
    const loading = () => box().replaceChildren(top(item.s), make("p", "dim pad", t("loading")));
    clearTimeout(waiting);
    if (box().hidden) { loading(); frame(true); }
    else waiting = setTimeout(loading, 400);
    return true;
  }
  function fail(subject, text) {
    clearTimeout(waiting);
    wanted = "";
    box().replaceChildren(top(subject), make("p", "dim pad", text));
  }

  const URL_TEXT = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]']/g;
  function plain(doc, text) {
    const pre = doc.createElement("pre");
    let at = 0;
    for (const m of text.matchAll(URL_TEXT)) {
      const a = doc.createElement("a");
      a.href = a.textContent = m[0];
      pre.append(text.slice(at, m.index), a);
      at = m.index + m[0].length;
    }
    pre.append(text.slice(at));
    return pre;
  }
  // Returns a whole document as text, and whether it asked for pictures from the network.
  function clean(blocks, pictures) {
    const doc = document.implementation.createHTMLDocument("");
    let remote = false;
    for (const b of blocks) {
      if (!b.html) { doc.body.append(plain(doc, b.text)); continue; }
      const d = new DOMParser().parseFromString(b.text, "text/html");
      d.querySelectorAll("script,noscript,iframe,frame,frameset,object,embed,applet,base,meta,link,form,audio,video,svg,math,template").forEach(e =>
        e.localName === "form" ? e.replaceWith(...e.childNodes) : e.remove());
      for (const e of d.querySelectorAll("*")) {
        for (const { name, value } of [...e.attributes]) {
          if (/^on/i.test(name) || ["srcset", "ping", "action", "formaction", "target"].includes(name)) e.removeAttribute(name);
          else if (name === "href" && !/^\s*(https?:|#)/i.test(value)) e.removeAttribute(name);
          else if (name === "src" || name === "background") {
            const cid = /^\s*cid:(.*)$/is.exec(value);
            let key = cid?.[1].trim();
            try { key = key && decodeURIComponent(key); } catch { /* used as it is */ }
            if (cid && pictures.has(key)) e.setAttribute(name, pictures.get(key));
            else if (!/^\s*data:image\//i.test(value)) { remote ||= /^\s*(https?:)?\/\//i.test(value); e.removeAttribute(name); }
          }
        }
        if (e.localName === "a" && e.href) e.title = e.getAttribute("href");
      }
      doc.head.append(...d.querySelectorAll("style"));
      const part = doc.createElement("div");
      for (const n of ["style", "bgcolor"]) if (d.body.hasAttribute(n)) part.setAttribute(n, d.body.getAttribute(n));
      part.append(...d.body.childNodes);
      doc.body.append(part);
    }
    const policy = doc.createElement("meta");
    policy.httpEquiv = "Content-Security-Policy";
    policy.content = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";
    const style = doc.createElement("style");
    style.textContent = ":root{color-scheme:light;background:#fff;color:#1d2422}body{margin:14px 16px;font:14px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}pre{white-space:pre-wrap;font:inherit;margin:0 0 1em}img{max-width:100%;height:auto}";
    doc.head.prepend(policy, style);
    return { html: "<!DOCTYPE html>" + doc.documentElement.outerHTML, remote };
  }
  const dataUrl = file => new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(r.result);
    r.onerror = () => no(r.error);
    r.readAsDataURL(file);
  });

  async function show(m, h) {
    if (m !== wanted) return;
    if (!h) return fail("", t("notFound"));
    let body, files = [];
    const pictures = new Map();
    try {
      body = CH.readBody(await messenger.messages.getFull(h.id));
      files = await messenger.messages.listAttachments(h.id).catch(() => []);
      for (const p of body.images) {
        try {
          const file = await messenger.messages.getAttachmentFile(h.id, p.partName);
          pictures.set(p.cid, await dataUrl(new Blob([file], { type: p.type })));
        } catch (e) { console.warn("Contact Timeline: image not read", e); }
      }
    } catch (e) {
      console.error("Contact Timeline:", e);
      if (m === wanted) fail(h.subject, t("notReadable"));
      return;
    }
    if (m !== wanted) return;

    const tab = make("button", "", t("openTab"));
    tab.addEventListener("click", () => messenger.messageDisplay.open({ messageId: h.id, location: "tab" }));
    const info = make("dl", "reader-info");
    const line = (name, value) => { if (value) info.append(make("dt", "", name), make("dd", "", value)); };
    line(t("from"), h.author);
    line(t("to"), (h.recipients || []).join(", "));
    line(t("cc"), (h.ccList || []).join(", "));
    line(t("date"), new Date(h.date).toLocaleString(LANG, { dateStyle: "full", timeStyle: "short" }));
    const inline = new Set(body.images.map(p => p.partName));
    line(t("attachments"), files.filter(f => !inline.has(f.partName)).map(f => f.name).join(", "));

    const { html, remote } = clean(body.blocks, pictures);
    const parts = [top(h.subject, [tab]), info];
    if (remote) parts.push(make("div", "note", t("remoteImages")));
    if (!body.blocks.length) parts.push(make("p", "dim pad", t("noText")));
    else {
      const f = make("iframe");
      f.title = t("emailText");
      f.setAttribute("sandbox", "allow-same-origin"); // no scripts; the page itself handles the links
      f.addEventListener("load", () => {
        f.contentDocument.addEventListener("click", e => {
          const a = e.target.closest?.("a[href], area[href]");
          if (!a) return;
          const href = a.getAttribute("href").trim();
          if (href.startsWith("#")) return;
          e.preventDefault();
          if (/^https?:/i.test(href)) messenger.windows.openDefaultBrowser(href);
        });
        f.contentDocument.addEventListener("auxclick", e => { if (e.target.closest?.("a")) e.preventDefault(); });
        f.contentDocument.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
      });
      f.srcdoc = html;
      parts.push(f);
    }
    clearTimeout(waiting);
    box().replaceChildren(...parts);
  }

  document.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
  const split = document.getElementById("split");
  split.addEventListener("pointerdown", e => {
    split.setPointerCapture(e.pointerId);
    document.body.classList.add("dragging");
  });
  split.addEventListener("pointermove", e => {
    if (!split.hasPointerCapture(e.pointerId)) return;
    const w = Math.max(280, Math.min(window.innerWidth - 560, window.innerWidth - e.clientX));
    box().style.flex = `0 0 ${w}px`;
  });
  split.addEventListener("lostpointercapture", () => document.body.classList.remove("dragging"));
  return { open, show, close, clean };
})();
