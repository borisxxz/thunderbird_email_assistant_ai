# Thunderbird Email Assistant AI

English | **[中文](./README.md)**

![Thunderbird](https://img.shields.io/badge/Thunderbird-121%2B-%230F8FFF?logo=thunderbird&logoColor=white)
![Source version 0.0.33](https://img.shields.io/badge/source-0.0.33-indigo)
![License](https://img.shields.io/badge/license-MIT-green)
![CI](https://img.shields.io/badge/CI-GitHub%20Actions%20%2B%20CNB-blue)

> Tag and file email in Thunderbird, summarize a message, translate its text or draft a reply. Choose a local or hosted model and a Chinese or English interface.

## Repository migration

We moved this project to a clean repository to keep personal contact details in older Git records out of public view. The project URL, add-on ID and update channels stay the same.

- **Using Thunderbird?** Check for updates in Add-ons and Themes. If automatic updates fail, download the XPI for your original channel from [GitHub Releases](https://github.com/borisxxz/thunderbird_email_assistant_ai/releases) or [CNB Releases](https://cnb.cool/boris007/thunderbird_email_assistant_ai/-/releases) and install it over the existing add-on.
- **Working with the source?** Save your local changes and make a fresh clone from [GitHub](https://github.com/borisxxz/thunderbird_email_assistant_ai) or [CNB](https://cnb.cool/boris007/thunderbird_email_assistant_ai). Reapply only the changes you need. Do not push old branches, tags or a mirror from a previous clone.

## 0.0.33 upgrade guide

Check your channel’s release page for the latest available XPI. Upgrading from 0.0.32 requires no new permissions. If you installed a test build with the same version number, install the official XPI from the same channel over it once available.

- **Translate entire long messages.** For messages over 24,000 characters, select **Translate** to preview the request count. Choose **Translate full message** to send all readable text in parts, or translate just the first 24,000 characters.
- **Cancel and resume.** Continue skips completed parts. You can retry failed parts separately. Text already sent cannot be recalled. Each request may use credits.
- **Review details.** If the assistant flags a possible issue with list numbers, links, tables or time zones, select **Review part** to jump to that section.

### Upgrading from earlier versions

- **Translate** asks the model to keep time zones. The assistant checks common English and Chinese time zone names, abbreviations and UTC/GMT offsets on your computer. If a time zone appears to be missing, it asks you to check the original without rewriting the translation or retrying automatically. Always verify dates, times and their corresponding zones before scheduling a meeting.
- **AI Summary** waits up to 120 seconds for a single message when the model uses `localhost`, `127.0.0.1` or `[::1]`. This gives the model time to load. Other hosts still have 60 seconds. If the request times out, check the model service and try again.

Open a message and click **AI Mail Assistant** in its toolbar. Since 0.0.31, **AI Summary**, **Translate** and **Smart reply** appear at the top of the window. Drafting and copying require no compose permission. The add-on never sends mail automatically.

Upgrading from 0.0.30 keeps your settings and existing host grants.

Compared with `mcjkrs/thunderbird-email-ai-assistant` 1.0.3 (`f1c70e3`). Custom retains Chat Completions support. Automatic processing requires HTTPS or loopback HTTP. Redirects are blocked.

When upgrading from the public 0.0.28 or 0.0.29 release, the assistant keeps your settings and clears the old all-sites permissions. Review the address in **Providers** and save again. Thunderbird asks for access to the configured scheme and host the first time you save, test the connection or fetch models without that grant. Declining leaves your saved settings intact and sends no request. If the old permissions could not be cleared, close and reopen settings to retry.

Incoming tagging defaults to off. Verify the saved endpoint and model, select accounts and save. Eligible new messages send headers, text and attachment names to that service and may incur charges. Messages are never moved automatically. The incoming mail page explains why an account is paused. Resetting the skip list can resume processing for previously enabled accounts. To keep an account off, clear its checkbox and save first, or stop automatic tagging for all accounts.

Re-enable tagging after changing the destination (including its port), key or model. Stopping tagging or revoking host access discards pending results even if you immediately restore the same settings. Requests already sent cannot be recalled. New mail events can run immediately after re-enabling. Mail received while tagging was off is not automatically reprocessed.

Add classic rules in Custom tags. Existing names and keys take precedence. Tagged indicates a recognized boolean result. SPF, DKIM and scam warnings are model suggestions only. Check the server's authentication results independently. Manual review, filing, summaries and translation remain available.

**Fetch Models** and **Test Connection** each time out after 20 seconds. The connection test sends a short `ping` and may use provider credits. After connecting, use a synthetic email to check classification, summaries and translation. The assistant discards replies marked as refused or incomplete. The original summary stays available if translation fails.

## Tribute

This project is a ground-up rewrite built on the ideas of [mcjkrs/thunderbird-email-ai-assistant](https://github.com/mcjkrs/thunderbird-email-ai-assistant). Full credit to the original author for the core concept — AI-powered mail tagging.

## Features

### Two AI surfaces

| Surface | Where | What it does |
|---|---|---|
| **Batch panel** | Toolbar button | Select messages → AI analysis → review/adjust suggested tags per message → apply |
| **Single message** | **AI Mail Assistant** in the message toolbar | Popup with summary, sender, suggested tags (one-click apply), translation and smart replies |

**Translate** uses the original readable message body and targets the interface language. Select **Translate** at the top of the window. In 0.0.30, scroll past the summary and any suggested tags to **Translate this email**.

**Long messages** support full translation from 0.0.33 onward. For more than 24,000 characters, select **Translate** to preview the request count. This step sends no translation request. **Translate full message** sends the readable body to your chosen model one part at a time. To read only the beginning, translate the first 24,000 characters in one request. Shorter messages still translate in one click.

- Each part contains up to 4,000 UTF-8 bytes of body text. The assistant prefers paragraph, line and sentence boundaries. Multibyte scripts such as Chinese usually need more parts. The preview counts the initial requests. Resuming or retrying adds requests.
- Cancel to stop further requests. Text already sent cannot be recalled. **Continue** sends only unfinished parts. **Retry failed parts** sends only failed parts. Both skip successful parts.
- Switching tabs keeps your progress. Changing the interface language stops the current translation. Retrying the summary or closing the window clears the translation. Once finished, use **Choose translation range** to see the options again. You can return to the current translation before choosing a new range.
- For HTML messages, the single-message window keeps readable text, image descriptions and ordinary web links. It excludes image sources and embedded file links. Web links and their query parameters can contain personal information.
- The assistant displays plain text and tries to preserve paragraphs, lists, links and table rows and columns. It can restore one unexpected restart at 1 in a consecutive list if the other numbers match. For the last item it also needs a unique matching date or time. It flags some changes in structure or time zones. Use **Review part** in the footer to visit each flagged part without sending another request. Check important terms and numbers against the original.

**Smart reply** lets you select a concise, formal or friendly tone. By default the draft follows the language of the message. You can also choose Simplified Chinese or English. Add optional instructions, then click **Generate draft** to request a reply. Edit the draft in place. Regeneration asks before replacing your edits. The extension discards its draft when you close the window.

Thunderbird identifies the message language locally. If it cannot do so reliably, the model infers it. To accept, decline or reschedule, include your decision in the instructions. Leaving them blank asks for a brief acknowledgment that leaves decisions open. Check the recipient, dates, amounts and commitments before sending.

- **Copy draft** copies the edited text without compose access. On first use, **Open reply** requests optional compose access in the main Thunderbird window. It fills a plain-text reply to the original message. Check the text, sending identity and recipient before sending it yourself. The extension requests no send permission. If you decline access or a unique sending identity cannot be determined, you can still copy the draft.
- Once the body is available, both tools work even if the summary is pending or fails. Viewing a successful translation again in the same language reuses it. For short messages, click **Translate again** to refresh.

Opening the window requests a summary from the saved service. If you have tag rules, a second request asks for suggestions. Translation and draft generation each send the body again and may use provider credits. Summaries, suggestions and drafts use up to the first 24,000 characters. Translation uses the readable body, including the remaining parts when you choose full translation. These requests exclude attachment content. Summaries and suggestions can include message headers and attachment names. Reply requests add your tone, language and instructions to the body. They omit account details, the summary and previous drafts. Addresses written in the message body or instructions are still part of the text sent to the model.

Changing the provider, address, model or API key, or revoking host access, stops further requests from that window. Data already sent cannot be recalled. Copy any draft you want to keep, check your settings and reopen the window. Switching the interface language keeps unsaved provider edits, the summary and the reply intact. The next translation uses the new language.

**Diagnose** copies tag names, keys, mappings and failure counts by account number. Review the text before sharing it. Tag exports also contain prompts and folder settings. Resetting the list of skipped accounts clears learned skips and failure counts. Built-in account rules still apply.

Batch processing supports **tag only / tag + move / move only**. Eligible operations are retried at the end of the batch up to the configured limit. The assistant skips the "Processing Failed" tag when tagging fails, existing tags cannot be read or tagging is paused for the account.

**IMAP tag checks are local.** Thunderbird may show tags even when the server rejects them or discards them later. After reconnecting, check the server or a second client. If tags keep disappearing, consider **Move only** for batches and disable incoming tagging for that account.

After you confirm a batch, the assistant preserves existing tags and reads the results back. It counts a failure against the IMAP account where the write took place only if a newly requested tag is still missing after repeated checks of the same message and the tag definition is valid. Each message counts at most once per batch, after retries. Three accumulated failures pause tagging in subsequent batches and incoming processing. Connection errors, cancellations and tags lost only after reconnecting do not by themselves trigger a pause.

The assistant excludes a missing tag from the account’s failure count if the assistant saw it during a repair check or Thunderbird reported its removal from that copy. If the tag is still missing at the final check, the panel reports a failed repair and the assistant leaves the message in place.

Built-in rules for QQ Mail and Gmail check the first identity’s email address, falling back to the account name. For excluded or paused accounts, **Tag only** reports a failure. **Tag + move** still files the message if there is a destination. If the move succeeds but tag repair fails, both the moved and failed counts increase by one. **Check the destination folder and apply tags there if needed. Avoid moving the message again.**

Each window's panel reads the selection from the mail tab that opened it. If that tab closes, click the toolbar button in the mail tab you want to use. Only the originating panel offers **Retry** after an analysis error. It uses the original action and the current selection in that tab.

Windows share one review. If someone edits it in another window, an outdated confirmation or discard is rejected. Check the latest tags, destinations and action before confirming again. Removing every suggestion for a message leaves it in place with its original tags. It counts as a failure without retries or a failure tag. Other messages proceed normally.

A message already in its target folder counts as processed and adds nothing to the move count. If Thunderbird reports that the source folder forbids deletion or cannot confirm deletion rights, the assistant skips the move and reports a failure. Tags already applied stay in place. No failure tag is added. Even if Thunderbird reports sufficient permissions, the server may refuse to remove the original after making a copy.

**The assistant submits each IMAP move once per batch.** After submission, further attempts only check the result. Thunderbird can resend a command after losing the connection. When the server lacks direct move support, the client copies the message first. If the server saves the copy but the reply gets lost, a retry can leave multiple copies. The original may also remain.

**If you see Needs review, sync both folders and check the original, the number of copies and their tags before retrying.** After completion or cancellation, this total includes failures and unconfirmed moves. The warning lists the review row numbers for unconfirmed moves. These do not count as processed or moved. The assistant skips tag repair and the failure tag and leaves all copies in place.

- Within an IMAP account, the assistant asks for review if it cannot confirm a move after an error or if the destination goes from no matches to multiple messages with the same Message-ID. **Move only** also checks for copies.
- When moving from IMAP to another account, check whether the original is still there even if Thunderbird reports success. When uploading from a local folder to IMAP, check both folders if the request fails or times out.

Some servers drop classification tags during a move. The assistant briefly retries an empty destination lookup while Thunderbird indexes new mail. Before confirming a delayed move or restoring missing tags, it compares the Message-ID, size and other headers. Thunderbird may fetch the whole message from the mail server for this check. The check makes no model requests. A pre-existing copy, several reviewed messages with the same Message-ID going to the same folder, or conflicting results prevent confirmation and tag repair by Message-ID.

The assistant checks the folder again after reading the headers. It confirms a delayed IMAP move or proceeds with tag repair only if the same message is still the sole match. Just before repair, it reads the tags again to preserve your changes to other tags. If a selected classification tag was present on the destination copy and disappears during verification, the assistant skips repair for that message and asks you to check it.

If Thunderbird reports success but the assistant cannot verify the destination copy or its tags, the panel keeps the move count and shows how many messages went unchecked. The assistant can only see what Thunderbird has synced locally. It can miss a second copy that syncs later and won't restore tags on that copy. Edits between the last read and the write can also go undetected. Sync the folder, then check the copies and restore any missing tags manually.

Cancellation stops further writes. Tag updates and moves already sent may still complete. If you cancel during processing, rows that never started count as failures. Submitted IMAP moves with an unknown outcome appear under **Needs review**.

Tag sync reuses existing names and tries `_ai`, `_ai2` and so on when another tag owns a key. After a language change, the next sync keeps the same “Processing Failed” key for old and new messages. It preserves the color and order, and only renames a tag it manages when the translated name is free.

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

1. Choose a provider in the add-on options and verify its address. Enter an API key for cloud providers or if your Custom gateway requires one. For local Ollama, start the service and install a model first.
2. Select **Fetch Models**, then choose or type the name of an available text model. Select **Test Connection** and save your settings once the test succeeds.
3. For filing: bind target folders to your tags in "Custom Tags" (auto folder by default)
4. Select messages in the list → toolbar button → choose the action mode → Start → Confirm → Apply

If local Ollama returns HTTP 403, open **Installation & startup help** in the add-on’s Ollama settings. Add the full `moz-extension://…` origin shown there to Ollama’s `OLLAMA_ORIGINS`. Keep existing entries and separate origins with commas. Restart Ollama and test the connection again. You only need this extension’s origin, which can change with the Thunderbird profile. See the [Ollama FAQ](https://docs.ollama.com/faq#how-can-i-allow-additional-web-origins-to-access-ollama).

## Build & Release

### One-time setup

1. Create a dedicated [CNB access token](https://cnb.cool/profile/token) with limited scope and lifetime. Grant only repository code read/write access (`repo-code:rw`). Read-only deploy tokens cannot push.
2. In the GitHub repository, open **Settings → Secrets and variables → Actions → New repository secret**. Enter `CNB_TOKEN` for Name and paste only the token in Secret. Omit the username, prefixes and quotes.
3. Make sure the `github` remote uses SSH (a global git `insteadOf` rewrite may redirect GitHub HTTPS to a mirror, which breaks pushes):

```bash
git remote set-url github git@github.com:borisxxz/thunderbird_email_assistant_ai.git
```

### Check CNB sync access

Once both sites point to the same `main` commit, open **Actions → Release → Run workflow** in the upstream GitHub repository and select `main`. The isolated `check-cnb` job reads CNB main with the sync secret, verifies the commit and runs `git push --dry-run`. It does not change any branches, tags or releases. If the commits differ, review both branches first. A successful check confirms the Git push connection. Branch and tag protections still apply to real updates.

### Routine release

Update the manifest, package and lockfile root versions together and add localized notes in `src/core/changelog.js`. Run `npm ci`, `npm test` and `npm run build` before publishing.

1. Choose a new version and leave the live CNB feed on the previous downloadable XPI while preparing it. Fast-forward main, verify identity, permissions, channel URLs and loading, then push only the matching `v<version>` tag for the tested GitHub main commit.
2. GitHub validates both flavors before publishing the draft with all four attachments. Manual workflow runs only build and verify. Existing releases and tags are never overwritten.
3. Only upstream tag pushes run `sync-cnb`. If `CNB_TOKEN` is missing, the mirror job fails and the GitHub release stays published. Restore the secret and rerun only the failed job, or follow the next step for manual recovery. The workflow fast-forwards CNB main and adds only this tag. It advances both copies of the feed after the CNB download matches the staged XPI contents. Review any divergence before continuing.
4. For manual recovery, confirm both sites point to the tested commit, then push this tag only where missing. Download the GitHub release’s `*-cnb.xpi` to a temporary directory, run `python test/release-check.py promote <path>` and inspect the change to `updates-cnb.json`. Fast-forward both sites to the same feed commit. Investigate mismatched packages before continuing. Check both links in isolated profiles.

After publishing, run `node scripts/verify-release.mjs v0.0.33 --wait` with the actual release version. The `v` prefix is optional. The script polls for up to 20 minutes, checks the add-on ID, version and link in each feed, then downloads all three XPIs and checks their versions, IDs and update URLs. The manifests (including permissions) and files must match across packages except for the update URL. Compare each reported SHA-256 with an independent record for that asset and test client upgrades using the [smoke checklist](doc/smoke-test.md).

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

A timed-out move may still finish on the server. Within the same account, the remaining retries check for delivery without sending the same move again. If the source disappears, the destination must contain a single match for its Message-ID before the extension counts the move as successful. Check both folders before manually retrying an unconfirmed move.

Confirmation reuses the original destination, including automatic folders and move-only fallback for accounts without tag support. Cancelling cannot undo a move already sent to the server. It stops the extension from starting another tag update at the destination.

The assistant queues tag synchronization requests from startup and settings changes. A stale busy flag from an interrupted session no longer blocks synchronization. Matching tag names are reused. If another label already owns a key, the extension tries `_ai`, `_ai2` and further suffixes to preserve the existing label.

Batch analysis and summaries send message content to the model provider you select. Review the service URL, provider, selected messages and length limits before processing sensitive mail.

## License

[MIT](./LICENSE)
