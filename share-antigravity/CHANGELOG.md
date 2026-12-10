# Changelog

All notable changes to the `ef-share` plugin for Antigravity are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.2] - 2026-12-09

### Fixed
- **Model and reasoning effort reporting.** `prepare` now extracts and reports the distinct neural models and reasoning efforts recorded on `PLANNER_RESPONSE` steps (`models`, `efforts`).

## [0.3.1] - 2026-12-09

### Fixed
- **Bundled multi-file HTML deliverables (Vite, Three.js, React/Vue/Svelte SPAs).**
  `upload` and `send-results` now promote unbuilt bundler source HTML
  (`<script src="/src/…">` importing bare npm packages without an `importmap` or
  stylesheets in JS) to its fresh compiled `{dist,build,out}/<entry>.html`,
  skip missing server-inferred build candidates without counting them as deleted
  files, bundle site-root-relative (`/assets/…`, `/cover.jpg`, CSS
  `url(/assets/…woff2)`), document-relative (`assets/lazy.css`), and dynamically
  concatenated JS asset directories (`'/textures/' + name + '.jpg'`) confined
  inside the page's folder, and rewrite root-relative URLs with an isolated
  in-memory `Storage` fallback during headless preview capture.

## [0.3.0] - 2026-11-25

### Added
- **Session update, replacement, and deletion flows.** `ef-share.mjs upload` and
  `send-results` now surface `existingSession` from `/api/share/upload`, and the
  `share` skill passes `{ source: "antigravity", sourceSessionId }` to
  `share_begin`. Updating an already-published conversation reuses its existing
  `visibility`, `title`, `summary`, `tags`, and `tos` by default; when
  `continuation.ok` is `false`, the skill asks for explicit confirmation before
  passing `replace: true` to `share_publish`.
- **Fast metadata/visibility updates and permanent deletion.** The `share` skill
  documents `share_update` (metadata/visibility-only updates without
  re-uploading the transcript) and `share_delete` (`confirm: true` after
  explicit user confirmation).

## [0.2.3] - 2026-11-24

### Added
- **Active publisher handle announcement.** The `share` skill now reads
  `publisher` from `share_begin` and explicitly states which `@handle` (and
  display name) will own the published session before uploading.

### Fixed
- **`refsInHtml()` ignores `<script type="application/json">` data blocks.**
  Inline JSON payloads inside HTML results are no longer scanned as asset
  references, preventing unrelated local paths embedded in JSON strings from
  being pulled into published result bundles.

## [0.2.2] - 2026-11-23

### Changed
- **Where to sign in, in the app.** The README and the skill named only the
  `agy` CLI's way. They now name the Antigravity app's too: Customizations →
  Installed → **ElasticFlow Share** → the **Accounts** tab → the `share` server
  → **Sign in**. A sign-in made in the app serves the `agy` CLI too — seen with
  the app 2.34.0 and `agy` 1.5.15. When the Share server is not signed in, the
  agent names both places, the app's first: the app's way was followed to the
  end, the CLI's as far as its request for a code.

## [0.2.1] - 2026-11-23

### Changed
- **Where to sign in.** The README and the skill said Antigravity asks for the
  sign-in by itself the first time, or offers it under `/plugin`. It does
  neither in `agy` 1.5.15: the Share server is signed in from `/mcp` — the
  `ef-share_share` server, **Authenticate** — and the CLI then asks for an
  authorization code to paste. Both texts say so now, and the skill tells the
  agent that the code is the person's to paste and never to ask for.

## [0.2.0] - 2026-11-23

### Added
- **Publish a page the session made, as a result a reader can run.** After the
  session is uploaded, the agent lists the HTML pages the session wrote that are
  still files in its folder — each with exactly the files it would publish, by
  name: the page and the local files it loads from its own folder, never the
  folder around it — and asks. A result is published only on your yes, given
  after you have seen that list; publishing the session again without it takes
  it down. A page that was not listed (one a script made, one outside the
  session's folder) is listed when you name it.
- A picture of each published page is taken on your machine, in the installed
  Chrome, Edge, Chromium or Brave, and published with it: it is what a reader
  sees before they press Run. You are told where the picture is before
  anything is public, and a result can be published without one.
- What a result may hold is checked on your machine by the server's own rules
  (file types, names, sizes) before anything is sent, and each file is sent
  only while it still holds what was listed — a file changed in between stops
  the upload. Secrets found in a result's files are reported, not removed: a
  result is published byte for byte.

### Changed
- Your yes is a yes to the list you were shown: every list has an id, a
  result keeps its number however often the list is made again, and
  `send-results` sends nothing when the list is no longer the one you
  answered — after a page was added or a file changed.
- The pages are named by the server, from the session's record — the plugin
  still does not read the conversation. A name is used only when it is a file
  inside the folder the session ran in (the folder the publish was run from); anything else is counted and
  not opened.
- Publishing a result sends the session's record a second time, together with
  the chosen files, under a fresh ticket (`send-results`); the first upload is
  left unpublished and is removed by the server.
- `clean` also removes the list of results and the pictures kept beside the
  snapshot.

## [0.1.0] - 2026-11-23

### Added
- **Publish an Antigravity session to ElasticFlow Share**, from the Antigravity
  app, the `agy` CLI and the IDE alike: the `share` skill (`/share`, or just
  ask) and the bundled Share MCP server.
- The session is found by its own id (`ANTIGRAVITY_CONVERSATION_ID`) — never by
  "the newest file" — and its transcript is uploaded as Antigravity wrote it;
  what is published is chosen on the server.
- Redaction candidates are shown grouped by finding; chapters are authored from
  the turn list the server returns.
