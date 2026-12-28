"use strict";
// Texts are in _locales. Thunderbird picks the language of its own interface, or en_US.
const t = (key, ...values) => messenger.i18n.getMessage(key, values.map(String));
const LANG = t("locale");
const number = n => n.toLocaleString(LANG);
// Singular or plural text; $1 is the number.
const tn = (key, n, ...values) => t(`${key}_${n === 1 ? "one" : "other"}`, number(n), ...values);

document.documentElement.lang = LANG;
for (const e of document.querySelectorAll("[data-t]")) e.textContent = t(e.dataset.t);
for (const e of document.querySelectorAll("[data-t-label]")) e.setAttribute("aria-label", t(e.dataset.tLabel));
for (const e of document.querySelectorAll("[data-t-hint]")) e.placeholder = t(e.dataset.tHint);
