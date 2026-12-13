# CarryMyChat

**Pick up where you left off, even when you switch AI assistants.**

CarryMyChat turns a conversation in **ChatGPT, Claude, or Gemini** into a message you can paste into a fresh chat, another AI, or a coding agent. It brings along the current task, decisions you’ve made, and what to do next. You can even check what the new assistant understood.

[Install](#install-in-chrome) · [Try it](#your-first-handoff) · [Check a reply](#test-what-the-new-ai-understood) · [Explore features](#choose-what-to-carry) · [Troubleshooting](#troubleshooting)

**Chrome 109+** · **No API key needed for the basic workflow** · **Text, files, and screenshot support**

## See it in action

You’ve spent half an hour planning a weekend in Paris. Your hotel is booked, you’ve moved the museum visit to Sunday, and a friend just told you they’re vegetarian. Then you hit a chat limit.

Here’s an example of what you could carry into a new chat.

> **Goal** — Finish a two-day Paris itinerary for two friends.
>
> **Already decided** — We’re staying near Bastille. The Louvre is booked for Sunday at 10 a.m.
>
> **Constraints** — Keep food under €40 per person per day. One of us is vegetarian.
>
> **Next step** — Plan Saturday afternoon and suggest a vegetarian-friendly dinner near the hotel.

If the next assistant schedules the Louvre for Saturday, **Test this handoff** helps you spot the mix-up and copy a correction. You can keep planning without retelling the whole trip.

## Install in Chrome

1. At the top of this GitHub repository, click **Code → Download ZIP**.
2. Extract the ZIP to a permanent folder. Open it and find the folder containing `manifest.json`, `src`, and `icons`.
3. Type `chrome://extensions` into Chrome’s address bar and press Enter.
4. Turn on **Developer mode** in the top-right corner.
5. Click **Load unpacked** and select the folder containing `manifest.json`.
6. Confirm **CarryMyChat** appears in the extensions list. Refresh any AI chat tabs you already had open.

**Where do I click?** Open a conversation on [ChatGPT](https://chatgpt.com/), [Claude](https://claude.ai/), or [Gemini](https://gemini.google.com/). Look for **Export for handoff** in the bottom-right corner of the chat. The Chrome toolbar icon opens settings.

## Your first handoff

<details>
<summary><strong>Want to practice? Try these two messages in a new chat.</strong></summary>

Send this first.

> Help me plan a weekend in Paris for two friends. We’re staying near Bastille. Let’s visit the Louvre on Saturday. Keep food under €40 per person per day.

After the assistant replies, send this update.

> Change of plans. I booked the Louvre for Sunday at 10 a.m. One of us is vegetarian. Next we need to plan Saturday afternoon and dinner near the hotel. For now, just confirm the changes.

Use this conversation in step 1 below. Check whether the new assistant remembers the change to Sunday.

</details>

1. **Open the old conversation.** Choose the thread that contains your latest decisions.
2. **Click Export for handoff → Start export.** CarryMyChat reads the messages and scrolls to find older ones. Wait for the message count to appear.
3. **Check the title and history.** Use **Show checks** to see what was found. If older messages are missing, choose **Continue loading older messages**.
4. **Choose Smart** for your first transfer. Open **Preview handoff** and check the current objective. If you edit the preview, use **Copy this text**. Otherwise, click **Copy handoff**.
5. **Open a new chat.** Paste with **Ctrl+V** on Windows or Linux, or **Cmd+V** on Mac. On supported sites, you can also use the **Paste** button to insert your saved handoff.
6. **Review and send.** Attach any files the new assistant needs. If your message is split into numbered parts, send them in order in the same chat.

Try asking *“What’s already booked, and what do we still need to plan?”* In the Paris example, a good answer should mention Sunday’s museum booking and leave Saturday afternoon open.

## What makes CarryMyChat different?

| When this happens | How CarryMyChat helps |
| --- | --- |
| You changed your mind halfway through a long chat. | Preview the active task and edit it before copying. Source references help you trace a decision back to the original message. |
| Your work spans several chats. | Group them in a project, pin one current task, and send just the changes since your previous handoff. |
| The next assistant gets a detail wrong. | Check its reply against the original conversation using pasted text or a screenshot. Copy a correction for the details you choose. |
| A new assistant can see a filename but can’t open it. | Check which files are embedded, available for upload, or accessible only to an agent with your project folder open. |

## Test what the new AI understood

This step is optional. It’s especially useful when a wrong date, budget, or requirement would change the answer.

1. After sending your handoff, return to the original chat and open **Test this handoff**.
2. Review the suggested questions, expected answers, and supporting lines. Edit or remove anything that misses the point.
3. Click **Copy questions** and send them to the new AI. The expected answers stay in CarryMyChat.
4. Under **Add the AI’s reply**, paste its response or use **Upload image**, **Paste screenshot**, or drag and drop. PNG, JPG, and WebP are supported.
5. For a long reply, add multiple screenshots in reading order. Use **Crop** to remove sidebars and unrelated text. Check the extracted text, especially dates, prices, and code.
6. Click **Analyze reply**. Compare the results with the original evidence, select anything you want to fix, and click **Copy correction**. Paste it into the new chat.

Here’s a correction you could send.

> The Louvre is booked for Sunday at 10 a.m. Please keep Saturday afternoon free for a different activity.

Use **Analyze another reply** to check the revised answer. The comparison is a review aid. You decide whether a paraphrase preserves the original meaning.

## Choose what to carry

| Mode | Includes | Good for |
| --- | --- | --- |
| **Quick** | The current task and essentials | A short follow-up |
| **Smart** | Relevant history, decisions, and next steps | Most transfers |
| **Full** | The whole captured conversation | Research, detailed reviews, and debugging |

<details>
<summary><strong>Review messages, recover older history, or import a ChatGPT export</strong></summary>

- Open **Review messages** to filter by speaker. Choose **Selected messages** to share specific turns or **Whole chat** to use all captured messages.
- If you see **Partial capture**, check the earliest message. Use **Continue loading older messages** to resume, **Recapture** to try again, or **Import older transcript…** to add a saved text or Markdown transcript.
- For a ChatGPT account export, extract the archive, open CarryMyChat settings, and find **Import a ChatGPT export**. Choose `conversations.json`, select a conversation, then copy the preview or download Markdown or JSON.

**Full** covers the messages CarryMyChat recovered. A partial capture can still have gaps.

</details>

<details>
<summary><strong>Save several chats as one project</strong></summary>

1. Click **Save to project**, enter a name such as “Paris weekend,” and choose **Create & save**.
2. Capture another related chat and save it to the same project.
3. Open the project. Choose **Set as current task** to pin a message, or **Type a task** to write your own.
4. Click **Resume project** to review progress, blockers, and the next step. Add a note or correct the task for this handoff.
5. Use **Copy project handoff** for a fresh chat or **Copy what changed** when the assistant already has your earlier brief.

Use **Back up** to save your projects locally. You can import the backup on another machine or delete projects you’ve finished.

</details>

<details>
<summary><strong>Share documents, code, attachments, and project folders</strong></summary>

Use **Add files** to choose a project folder. Review the suggested files, check ambiguous matches, and select what you want to share. CarryMyChat keeps code from the old conversation separate from the current files on your computer.

| File status | What to do |
| --- | --- |
| Text embedded | Review the text included in the handoff. |
| Can attach | Download the file and upload it to the receiving chat. |
| Repo path only | Open the project folder in your coding agent or provide the file separately. |
| Archive only | Extract the file from the ZIP if your AI can’t read the archive. |
| Unavailable | Use **Replace with a file…** in the project preview if you have a local copy. |
| Unscanned | Review the binary file or nested archive yourself before sharing. |

The archive can include original attachments, named source files, code snippets, patches, and a workspace snapshot. Use **Download selected ZIP** in a project to share a smaller group of files. A filename alone gives the receiving AI a reference to a file.

</details>

<details>
<summary><strong>Export for a bot, coding agent, API, or backup</strong></summary>

Open **Transfer options** and pick a destination.

| Destination | How to use it |
| --- | --- |
| **Any chat or bot** | Copy the brief or download `HANDOFF.txt`. For short message limits, set **Message limit**, click **Prepare numbered parts**, and copy each part in order. |
| **Coding agent** | Copy the agent brief or download `AGENT_BRIEF.md`. Open your project in the agent so it can inspect the referenced files, startup commands, and tests. |
| **API or workflow** | Export `handoff.json`. Use the schema, field notes, and sample payload to connect a workflow. Save a preset with a destination URL, output format, field mapping, and message limit. |
| **Full archive** | Choose **Download linked files** if you want available attachments. Click **Download Handoff ZIP** for the brief, captured transcript, file inventory, and included files. |

For a readable record, choose **Download full transcript**. You can also export messages as plain text, Markdown, or JSON, with optional headers, dates, and message numbers.

</details>

## Privacy and settings

Click the CarryMyChat toolbar icon to open settings. The default handoff and screenshot text extraction work without an API key.

- **Local processing.** The extension reads screenshot text on your device and stores saved projects and preferences in your browser profile.
- **Optional AI features.** You can configure an OpenAI-compatible endpoint for long-chat summaries or advanced reply analysis. These features send the relevant content to the configured endpoint. Advanced analysis can include screenshots if you enable vision and give consent.
- **Sharing controls.** Review the preview and keep **Redact secrets** enabled. Check sensitive documents, screenshots, and unscanned archives yourself. Downloading linked files contacts their original hosts. You choose what to paste, attach, and send.

## Troubleshooting

| Problem | Try this |
| --- | --- |
| The export button is missing. | Check that CarryMyChat is enabled, refresh the tab, and open an existing conversation on a supported site. |
| The wrong task appears. | Check the chat title and selected project. Edit the preview or update the pinned task. |
| The destination rejects a long message. | Use **Quick** or **Prepare numbered parts** with a smaller limit. |
| The AI only sees a list of ZIP entries. | Paste the brief, extract the archive, and upload the specific files it needs. |
| Screenshot text looks wrong. | Crop to the reply, correct the extracted text, or paste the original text directly. |
| Copying fails. | Download `HANDOFF.txt`, open it, and copy the contents manually. |

## Contribute

Found a chat layout that CarryMyChat struggles to read? Open a GitHub issue with your browser version, extension version, source AI, and steps to reproduce. A short sample conversation or cropped screenshot helps protect your private chats.

To run all test files with Node.js, open a terminal at the repository root and run the following command.

```bash
(for suite in tests/*.mjs; do
  node "$suite" || exit 1
done)
```

After editing the extension, click **Reload** at `chrome://extensions` and refresh the chat tab. Try a short chat and a longer thread that loads older messages as you scroll.

**Did CarryMyChat save you from explaining a project twice?** Star this repository on GitHub so you can find it again and help others discover it.
