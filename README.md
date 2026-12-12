# CarryMyChat

**Switch AI. Keep the conversation.**

CarryMyChat is a Chrome extension for continuing a conversation in another AI chat, bot, or coding agent. It turns a long thread into a message you can paste, with the current task, decisions, relevant excerpts, and what to do next.

Capture conversations from **ChatGPT, Claude, and Gemini**. Paste the result into any tool that accepts text.

[Install](#install-in-chrome) · [First handoff](#make-your-first-handoff) · [Features](#choose-what-to-share) · [Check the new AI](#test-this-handoff) · [Troubleshooting](#troubleshooting)

## What makes CarryMyChat different?

Imagine you spent one chat building a bulk video downloader. In a second chat, you decided that each finished video should go straight into your app’s library. When you switch AI tools, the new assistant might read the first request and start building the downloader all over again.

CarryMyChat gives you three ways to prevent that.

- **Pin the current task across chats.** Save both conversations to one project and pin “Save each finished video to My Library.” That task leads the next handoff.
- **Show where a claim came from.** Follow a reference back to the original chat and message. You can see whether a fix was proposed, reported as complete, or confirmed by the user.
- **Check what the next AI understood.** Ask a few questions, compare its answers with the original evidence, and copy a short correction for anything it missed.

Here’s an example of the context you could send.

> **Already working** — The downloader accepts multiple video links.  
> **Current task** — Add the endcard and save each finished video to My Library.  
> **Keep in mind** — If one link fails, save the successful videos and show which link failed.  
> **First step** — Inspect the existing download and library-save functions before editing.

## Install in Chrome

1. On this repository’s GitHub page, choose **Code → Download ZIP**.
2. Extract the ZIP to a folder you plan to keep.
3. Open `chrome://extensions` in Chrome and enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder that contains `manifest.json`.
5. Refresh any ChatGPT, Claude, or Gemini tabs you already had open.

## Make your first handoff

1. Open the conversation you want to continue. Click **Export for handoff** in the bottom-right corner.
2. Click **Start export** if prompted. CarryMyChat reads the conversation and loads older messages where available.
3. Check the chat title and message count. Choose **Smart** for a typical transfer.
4. Open **Preview handoff**. Check the current objective, correct any outdated details, and click **Copy handoff**.
5. Open a new chat in the AI of your choice. Paste with **Ctrl+V** on Windows or Linux, or **Cmd+V** on macOS. Review the message and send it.

If you see **Part 1 of 3**, send all three parts in order in the same chat. The first part tells the receiving AI to wait until the last part arrives.

## Choose what to share

| Mode | What it includes | When to use it |
| --- | --- | --- |
| **Quick** | The task and essential details | A short follow-up or a chat with a small message limit |
| **Smart** | The task, relevant history, decisions, and next steps | Continuing an ongoing project |
| **Full** | The entire captured conversation, split into parts when needed | Reviewing an exact exchange or tracing a long debugging session |

### Review the conversation

- **Review messages** lets you inspect captured messages, filter by speaker, and choose the whole chat or selected messages.
- **Partial capture** means some history may be missing. Choose **Continue loading older messages** to recover more while keeping the messages already captured. You can also import an older text or Markdown transcript.
- **Preview handoff** lets you check what will be copied. Review the readiness indicators for missing attachments and gaps in the captured history.

### Pick a destination

Open **Transfer options** to choose how you want to continue.

| Destination | What to use |
| --- | --- |
| **Any chat or bot** | Copy the brief or download `HANDOFF.txt`. Set a character limit to prepare numbered parts. |
| **Coding agent** | Give the agent `AGENT_BRIEF.md` and open the project folder in its workspace. The brief points to relevant files and known startup or test commands. |
| **API or workflow** | Export `handoff.json` with its schema and sample payload. Save a preset for your preferred format, field mapping, message limit, and destination URL. |
| **Full archive** | Download a ZIP with the brief, transcript, file inventory, available attachments, extracted code, and optional project files. |

For a readable record of the captured chat, use **Download full transcript**. A transcript is useful when the receiving AI needs the exact wording of an earlier message.

## Continue a project across several chats

1. Click **Save to project** after capturing the first chat. Create a project and give it a name.
2. Capture another related chat and save it to the same project.
3. Choose **Set as current task** on the message you want to resume. You can also write the task yourself.
4. Open **Resume project**. Review the last reported result, blockers, relevant files, and next step. Correct the task or add a note before sharing.
5. Choose **Copy project handoff** for a fresh session. Use **Copy what changed** for a session that already received the previous checkpoint.

A checkpoint records the progress available to CarryMyChat. If an earlier assistant said a test passed, check the cited output or rerun it before relying on that result.

## Transfer code and files

Use **Add files** to choose source files or a local project folder. CarryMyChat can match paths mentioned in the conversation, extract code blocks and patches, and keep earlier AI suggestions separate from the files in your current project.

| File status | What the receiving AI can access |
| --- | --- |
| **Text embedded** | The selected file’s text is in the handoff. |
| **Can attach** | The file is available for you to upload to the new chat. |
| **Repo path only** | An agent with the project open can look up the path. A browser chat needs the file contents separately. |
| **Archive only** | The file is inside the ZIP. Extract it if the receiving tool can only see filenames. |
| **Unavailable** | The extension could not retrieve the file. Retry the download or supply a replacement. |

**For developers** — If you’ve edited code locally since the last chat, use the current project folder. A historical code block shows what was suggested at the time. A matching snippet in a file confirms that text is present. Running the project tells you whether the change works.

## Test this handoff

Use this optional check before giving a new AI a task where a missed detail could waste time.

1. Send the handoff to the receiving AI.
2. In CarryMyChat, open **Test this handoff**. Review the suggested questions, expected answers, and supporting lines. Edit or remove weak questions.
3. Click **Copy questions** and send them in the same AI chat. The expected answers stay in CarryMyChat.
4. Paste the response into **Paste the AI’s reply** and click **Check answers**. If your build offers screenshot input, you can also paste or upload an image and review the extracted text.
5. Compare each answer with the cited message. Select the details that need fixing, then click **Copy correction** and send the correction to the AI.

For the video example, try asking, *“What already works, and where should a finished video go?”* If the AI proposes rebuilding the downloader, a useful correction is *“Bulk downloading already works. Extend the existing flow to save each finished video to My Library.”*

Treat the results as a review aid. A paraphrase can be correct even when it uses different words.

## Privacy and sharing

- Review the preview and file list before sharing. Keep **Redact secrets** enabled to mask detected sensitive text.
- Check source files, logs, and screenshots for credentials or personal information. Binary files and nested archives marked **Unscanned** need a manual check.
- Copying a handoff puts text on your clipboard. You choose where to paste it, which files to attach, and when to send it.

## Troubleshooting

| What happened? | What to try |
| --- | --- |
| I can’t see the export button. | Check that CarryMyChat is enabled at `chrome://extensions`, then refresh an open conversation on a supported site. |
| The handoff picked an old task. | Check the source chat and selected project. Edit the objective in Preview or pin the latest request in the project. |
| Earlier messages are missing. | Continue loading older messages, then check the earliest turn under **Review messages**. |
| The new AI sees filenames but can’t read the code. | Paste the brief, extract the ZIP, and attach the relevant files individually. |
| The copied message is too long. | Choose **Quick** or set a smaller message limit under **Any chat or bot** and prepare numbered parts. |
| Clipboard copying fails. | Download `HANDOFF.txt`, open it, and copy the text manually. |

## Development

From the repository root, run the test suite with Node.js.

```bash
node tests/run.mjs
```

After changing the extension, open `chrome://extensions`, click **Reload** on CarryMyChat, and refresh the chat tab. Test with a short conversation and a longer one that loads older messages as you scroll.

## Report a problem

Open a GitHub issue with your browser version, CarryMyChat version, source AI, steps to reproduce, and what you expected to happen. Use a short sample conversation or a cropped screenshot with private information removed.
