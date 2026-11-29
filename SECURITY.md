# Security Policy

## Supported versions

Only the latest released version of pdf-markup receives fixes. Please update to the newest release before reporting an issue.

## Reporting a vulnerability

Please report security issues privately rather than opening a public issue:

- Use GitHub's **"Report a vulnerability"** button (Security tab → Privately report a vulnerability): <https://github.com/jsglazer/pdf-markup/security/advisories/new>
- or open a regular issue **without** sensitive details and ask for a private channel.

Please include reproduction steps and the version you are running (see the app's About window). We aim to acknowledge reports within 14 days and to release a fix in a subsequent version.

## Scope

pdf-markup is a macOS application. Report anything that could let untrusted input (files it opens, data it receives) execute code, escape the app's sandbox or entitlements, or expose or corrupt your data.

## Known advisories in the bundled web core

`npm audit --omit=dev` reports high-severity advisories in `lodash-es`, `nanoid`, `chevrotain`/`langium` and a low one in `katex`. All of them are transitive through `@excalidraw/excalidraw` 0.18.1 → `@excalidraw/mermaid-to-excalidraw`, which pins those versions exactly, so `npm audit fix` cannot change them and `npm audit fix --force` would downgrade Excalidraw (breaking). The app never passes attacker-controlled template keys, object paths or ID sizes to those APIs, and the Mermaid import is not a feature here. The `Web dependency audit` workflow re-runs the audit on every web dependency change and weekly, prints the full report, and fails on any critical advisory. The pin moves as soon as an Excalidraw release updates `mermaid-to-excalidraw`.

## Web view hardening

The web core runs offline in a `WKWebView`: a CSP limited to the app's own origin, a content rule list that blocks every http(s) load, and a navigation policy that only allows `pdfmarkup://`. Web → native bridge messages must come from the main frame of that origin and carry a per-load capability token. The token is injected at document start and removed from the page before any other script runs, so script that runs later cannot forge sidecar writes.
