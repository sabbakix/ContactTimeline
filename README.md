# Contact Timeline

Estensione per Thunderbird (128 o successivo): mostra i contatti dal più recente e, per ognuno, tutte le email scambiate. Ricevute su sfondo bianco, inviate su verde chiaro; un clic apre l'email in un pannello laterale e le frecce passano da un'email all'altra.

Lavora solo in locale e in sola lettura: non ha i permessi per modificare, spostare o cancellare email.

- `ext/`: il codice dell'estensione
  - `indexer.js`, `db.js`: indice locale della posta
  - `view.*`, `reader.js`: contatti, storico e pannello dell'email
  - `_locales/`, `i18n.js`: testi in inglese US (predefinito) e italiano
  - `lib.js`: indirizzi, raggruppamento dei contatti, tempo rimanente
- `test/`: prove automatiche (`npm install`, poi `npm test`)
- `dist/`: pacchetti da installare

Per creare il pacchetto, comprimi in uno zip il **contenuto** di `ext/` (con `manifest.json` al primo livello) e usa l'estensione `.xpi`.
