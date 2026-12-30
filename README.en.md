# Thunderbird Email Assistant AI

English | **[中文](./README.md)**

![Thunderbird](https://img.shields.io/badge/Thunderbird-121%2B-%230F8FFF?logo=thunderbird&logoColor=white)
![Version](https://img.shields.io/badge/version-0.0.29-indigo)
![License](https://img.shields.io/badge/license-MIT-green)
![CI](https://img.shields.io/badge/CI-GitHub%20Actions%20%2B%20CNB-blue)

> AI mail assistant for Thunderbird — tag, file and summarize your inbox with any LLM (Ollama, OpenAI, Gemini, Claude, Mistral, DeepSeek or your own gateway). Fully bilingual 中文/English.

## Main branch preview — incoming mail

Compared with `mcjkrs/thunderbird-email-ai-assistant` 1.0.3 (`f1c70e3`). Save your provider again after upgrading to grant host access. Custom retains Chat Completions support. Automatic processing requires HTTPS or loopback HTTP. Redirects are blocked.

Incoming tagging defaults to off. Verify the saved endpoint and model, select accounts and save. Eligible new messages send headers, text and attachment names to that service and may incur charges. Messages are never moved automatically. Re-enable after changing the destination, key or model. Stopping cannot recall requests already sent. After a key change, existing jobs stop at the next permission check and discard pending results even if the same model is immediately re-enabled. Accounts marked as unable to sync tags are skipped until reset.

Add classic rules in Custom tags. Existing names and keys take precedence. Tagged indicates a recognized boolean result. SPF, DKIM and scam warnings are model suggestions only. Check the server's authentication results independently. Manual review, filing, summaries and translation remain available.

## Tribute

This project is a ground-up rewrite built on the ideas of [mcjkrs/thunderbird-email-ai-assistant](https://github.com/mcjkrs/thunderbird-email-ai-assistant). Full credit to the original author for the core concept — AI-powered mail tagging.

## Features

### Two AI surfaces

| Surface | Where | What it does |
|---|---|---|
| **Batch panel** | Toolbar button | Select messages → AI analysis → review/adjust suggested tags per message → apply |
| **AI summary** | Message toolbar button | Popup with summary, sender and suggested tags (one-click apply) |

Batch processing supports three action modes: **tag only / tag + move / move only**. Failures are skipped and retried at the end (attempts configurable); persistent failures get a "Processing Failed" marker tag.

### Filing

- Each tag can be bound to a target folder; by default a folder **named after the tag is auto-created** under the message's account (e.g. `Advertisement/`)
- Alternatively pick any existing folder, or disable moving for a tag
- The confirmation view shows where each message will go; adjust tags to change the destination

### More

- **Bilingual UI (中文 / English)** — one-click toggle in settings, summaries follow
- **Custom tags** — name / key / color / prompt with live validation; tags named exactly like existing Thunderbird tags are **reused automatically**; **JSON import & export**
- **7 LLM providers** — Custom gateway (default, optional API key), Ollama (local), OpenAI (Responses API), Google Gemini, Anthropic Claude, Mistral, DeepSeek
- **Custom endpoints** — any Base URL (scheme + host + port) and model per provider; point at local gateways like `http://127.0.0.1:8080/v1`; built-in "Fetch Models", "Test Connection" and a live full-endpoint preview
- **Advanced settings** — concurrency (1–8), temperature, max tokens, retry attempts (1–10)

## Install

1. Choose one update channel. Download `email_assistant-*-github.xpi` from [GitHub Releases](https://github.com/borisxxz/thunderbird_email_assistant_ai/releases) or `email_assistant-*-cnb.xpi` from [CNB Releases](https://cnb.cool/boris007/thunderbird_email_assistant_ai/-/releases). Both packages use the same extension ID.
2. In Thunderbird, open **Tools → Add-ons and Themes**. Click the gear, choose **Install Add-on From File…**, select the XPI, review the permissions and confirm.

For debugging only, use **Debug Add-ons → Load Temporary Add-on…** with a ZIP. Temporary add-ons disappear on restart and do not receive automatic updates.

## Quick start

1. Open the add-on options, pick a provider (local Ollama needs no config; cloud providers need an API key)
2. Custom provider: enter your gateway URL, hit **Fetch Models**, then **Test Connection**
3. For filing: bind target folders to your tags in "Custom Tags" (auto folder by default)
4. Select messages in the list → toolbar button → choose the action mode → Start → Confirm → Apply

## Build & Release

### One-time setup

1. Create a CNB access token: [cnb.cool](https://cnb.cool) → avatar → Settings → **Personal access tokens** → new token (repo write access)
2. Add it to GitHub secrets: repo **Settings → Secrets and variables → Actions → New repository secret**, name `CNB_TOKEN`, value = the token
3. Make sure the `github` remote uses SSH (a global git `insteadOf` rewrite may redirect GitHub HTTPS to a mirror, which breaks pushes):

```bash
git remote set-url github git@github.com:borisxxz/thunderbird_email_assistant_ai.git
```

### Routine release

Update the manifest, package and lockfile root versions together and add localized notes in `src/core/changelog.js`. Run `npm ci`, `npm test` and `npm run build` before publishing. After both sites are live, run `node scripts/verify-release.mjs v<version> --wait` to check both feeds and all three XPI links.

1. Choose a new version and leave the live CNB feed on the previous downloadable XPI while preparing it. Fast-forward main, verify identity, permissions, channel URLs and loading, then push only the matching `v<version>` tag for the tested GitHub main commit.
2. GitHub validates both flavors before publishing the draft with all four attachments. Manual workflow runs only build and verify. Existing releases and tags are never overwritten.
3. Only upstream tag pushes run `sync-cnb`. If `CNB_TOKEN` is missing, the mirror job fails and the GitHub release stays published. Restore the secret and rerun only the failed job, or follow the next step for manual recovery. The workflow fast-forwards CNB main and adds only this tag. It advances both copies of the feed after the CNB download matches the staged XPI contents. Review any divergence before continuing.
4. For manual recovery, confirm both sites point to the tested commit, then push this tag only where missing. Download the GitHub release’s `*-cnb.xpi` to a temporary directory, run `python test/release-check.py promote <path>` and inspect the change to `updates-cnb.json`. Fast-forward both sites to the same feed commit. Investigate mismatched packages before continuing. Check both links in isolated profiles.

### Two update channels

| Channel | Package | Update source | For |
|---|---|---|---|
| **CNB** | `email_assistant-*-cnb.xpi` | `updates-cnb.json` (CNB raw main) | Users in China |
| **GitHub** | `email_assistant-*.zip` / `-github.xpi` | `releases/latest/download/updates.json` | Users elsewhere |

- The channel is fixed by the package the user installed (Thunderbird does not route by IP)
- **After an update completes**, the extension compares versions at startup and opens a one-time "What's new" window; notes come from `src/core/changelog.js`, shown once per version (fresh installs get a one-time welcome note)
- Instances loaded via `Load Temporary Add-on` never check for updates; install the xpi permanently to test the update path
- After publishing, verify both update manifests report the new version and both releases serve their xpi

> Local build: `npm run build` → `web-ext-artifacts/`

## Development

- `doc/design-spec.md` — UI/UX design system spec
- `doc/thunderbird-addon-guide.md` — Thunderbird add-on development guide (workflow / permissions / debugging / publishing)
- Official docs: [webextension-api.thunderbird.net](https://webextension-api.thunderbird.net) / [developer.thunderbird.net](https://developer.thunderbird.net)

## Batch moves and privacy

A timed-out move may still finish on the server. The remaining retries check for delivery without sending the same move again. If the source disappears, the destination must contain a single match for its Message-ID before the extension counts the move as successful. Check the destination before manually retrying an unconfirmed move.

Confirmation reuses the original destination, including automatic folders and move-only fallback for accounts without tag support. Cancelling cannot undo a move already sent to the server. It stops the extension from starting another tag update at the destination.

The current source queues tag synchronization requests from startup and settings changes. A stale busy flag from an interrupted session no longer blocks synchronization. Matching tag names are reused. If another label already owns a key, the extension tries `_ai`, `_ai2` and further suffixes to preserve the existing label.

Batch analysis and summaries send message content to the model provider you select. Review the service URL, provider, selected messages and length limits before processing sensitive mail.

## License

[MIT](./LICENSE)
