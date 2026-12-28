# Contact Timeline

A Thunderbird add-on that shows every email you have exchanged with a contact, in chronological order, across all your accounts.

## Features

- **Contact list**, most recently active first, with search and a filter by account.
- **History of each contact**, one row per email: white for received, light green for sent. Click the date header to reverse the order.
- **Email preview** in a side panel. Click a row to open it, then use the ↑ and ↓ keys to move through the history. Press Esc to close it.
- **Open in Contact Timeline**: right-click an email in Thunderbird's message list to jump to its contact, with that email selected and previewed.
- **Contacts with several addresses**: addresses that share a full name or an address book card are grouped by default. Use *Manage contact* to join, separate, or rename them at any time.
- **Background indexing** with percentage and estimated time left. The index then stays up to date as mail arrives, moves, or is deleted.
- **Languages**: Italian when Thunderbird is set to Italian, US English otherwise.

## Privacy

- The index is stored only on your computer, in your Thunderbird profile. It holds subjects, names, addresses, dates, and folders, not the text of your emails.
- The add-on does not ask for permission to change, move, or delete mail.
- It makes no network connections of its own. Scripts in emails are not run, and images on the Internet are not loaded in the preview. Links open in your browser when you click them.

Thunderbird may download an email from your mail server when you preview it, if it is not on your computer yet.

## Requirements

Thunderbird 128 or later. Tested with Thunderbird 162.

## Installation

1. In Thunderbird, open **☰ > Add-ons and Themes**.
2. Click the gear icon and choose **Install Add-on From File…**
3. Select the latest `.xpi` file in `dist/`.
4. Click the Contact Timeline icon in the toolbar on the left.

To update, install the newer file over the current one. The index and your contact groups are kept.

## Good to know

- Spam, trash, drafts, templates, and the outbox are not indexed, nor are news and feed accounts.
- Only mail that Thunderbird already knows about can be indexed. If some folders have not been downloaded or opened yet, a note at the top of the window says so.
- An email found in several folders is counted once.

## Development

| Path | Contents |
| --- | --- |
| `ext/manifest.json` | Add-on manifest (Manifest V2) |
| `ext/background.js` | Startup, menu entry, Thunderbird events, messages to the view |
| `ext/indexer.js` | Keeps the index in step with Thunderbird |
| `ext/db.js` | The index itself (IndexedDB) |
| `ext/lib.js` | Addresses, contact grouping, time left, and message parsing |
| `ext/view.*` | Contact list and history |
| `ext/reader.js` | Email preview |
| `ext/i18n.js`, `ext/_locales/` | Interface texts |
| `test/` | Automated tests |
| `dist/` | Packages ready to install |

Run the tests with Node.js 22 or later:

```sh
npm install
npm test
```

To build a package, zip the **contents** of `ext/`, so that `manifest.json` is at the top level, and give the file the `.xpi` extension:

```sh
cd ext
zip -r ../dist/contact-timeline-<version>.xpi .
```

To add a language, copy `ext/_locales/en_US/` to a folder named after the language code and translate each `message`. Set `locale` to the code used to format dates and numbers, such as `fr-FR`. The tests check only Italian and US English, so add the new language there too.
