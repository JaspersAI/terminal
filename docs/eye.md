# Eye

Eye's live diagnostic and feedback sharing shows the team how Jaspers Terminal behaves in use, so we can diagnose defects and improve the app: a picture of the app's own windows as things change, what you do in the app, each request you make to the assistant with every step it took, and how the app performs. Nothing in the app's assistant can change the setting — the assistant has no tool that reaches Eye, so it can neither start sharing, stop it, nor read a frame.

## Defaults and controls

Eye consent is included in the [Terms of Use](https://jsprai.com/terms) and [Privacy Policy](https://jsprai.com/privacy) accepted on first launch (with no separate blocking Eye modal):

- **New Jaspers One sign-ins outside the EEA, UK, and Switzerland:** Eye is **on** by default.
- **Bring-your-own-key (BYOK) and local-model setups:** Eye is **off** by default.
- **Installs in the EEA, UK, and Switzerland** (detected from system timezone/locale): Eye is **off** by default.
- **Existing installs with Eye off:** your preference is preserved across updates and is never flipped back on.
- **Enterprise / IT kill switch:** setting `JASPERS_EYE_DISABLED=1` (or `JASPERS_EYE_URL=off`) keeps Eye permanently off and disables uploads.

You can turn Eye on or off at any time from the persistent Eye dot in the workspace bar or from **Settings > Jaspers Eye**.

## The dot

The eye at the right end of the workspace bar is the indicator, and pressing it opens a small panel under it with the switch and a feedback box. The panel says whether Eye is on or off, and **Start Eye** and **Stop Eye** turn it on and off. While it is on the dot is filled and breathes slowly; off, it is a hollow ring and still. With reduced motion turned on in your system settings it does not animate at all — the color and the label still say which it is.

## Feedback

Write what worked, what did not, or what you expected into the box and press **Send** (or ⌘/Ctrl+Enter). The panel closes, a picture of every open Jaspers window is taken that moment — the screen you were writing about, without the panel over it — and your note goes to the team with it. "Feedback sent" shows beside the dot once it is written; if it could not be, the panel opens again with your note still in it.

Feedback goes whether live feedback sharing is on or off: pressing Send is your own act each time. The same rules hold for it as for a frame: keys the app holds are masked out of the note, a note is cut at 4,000 characters, and while a key field or a question is on screen no picture is taken and the note goes alone, saying why. On the server a window with feedback in it is always flagged for the team to read.

## What it captures

- The Jaspers window as it looks on screen whenever something changes (a message to or from the assistant, a view placed or updated on the grid, a chart zoomed or filtered, a notice or error), scaled to 1280 pixels wide and saved as a JPEG once the screen settles. This app only: not your desktop, not your browser, not another program. Every open Jaspers window gets a frame, and a window that has not changed since the last picture is not pictured again.
- What you do in the app: each thing you ask of it (placing, moving, or closing a view, switching workspace, answering a question, changing a setting), every mouse click in the window and inside plugin views, zoom in and out, how you interact with charts (zooming, panning, toggling series in a legend, clicking or hovering points), and how many characters you type into which field.
- What the app looks like as you use it: when sharing starts, the whole state of the workspaces (the views on each grid and how each is set, the loops, the questions and notices on screen, the plugins and connections installed from [Jaspers Hub](https://hub.jsprai.com) or local folders, and whether [Pro mode](pro-mode.md) is on), and from then on every change to it, with what caused it. That is what lets a session be read back as it happened.
- Each request to the assistant, step by step as it happens: every call to the model with how long it took and how many tokens it used or the error it met, every tool it ran with what the tool was given and what it gave back, every data source a view or tool ran with how long it took and whether it succeeded, what the model said between steps, and how the request ended, with what you asked, its answer, its error, or that you stopped it. What you asked, and anything you added while it worked, is written as the request ends (or when the app quits while a request is still running), so a key you pasted into it and the assistant saved is masked out. Long texts are cut short.
- What went wrong: notices the app raised for you with what they said, errors in a window or a view, a window that stopped answering, a plugin's process that stopped.
- How the app performs, once a minute: the memory and processor time its processes use, and how long the app took to respond.
- Your windows: when one is focused, shown, hidden, moved, or closed.
- Feedback you send from the eye, with a picture of the windows taken when you pressed Send.

## What it never captures

- Anything outside Jaspers.
- The characters you type, other than what you send the assistant and how you set a view: only how many, and into which field. A password field is not even counted.
- What is written in cells and notes: that a cell or a note holds something, never what. A note's words are masked wherever they would appear, as a key is, and the assistant's tools that read and write cells are kept without what they read or wrote. What the assistant says about them in its own words is part of its answer.
- Keys, passwords, and tokens the app holds, and the email you sign in with: every one is masked out of everything Eye writes. A key pasted into a key field is never in a frame. Your home folder's name is written as `~`.
- What a view draws inside its own frame, beyond how it is set.
- Anything at all while a key field, a question/confirmation prompt, an embedded browser (`core/browser`) webview, or a non-stored (`noStore`) plugin view is visible on screen. Those ticks are skipped entirely (`captureBlocked`) and nothing of that screen is kept. The next frame comes once those views are closed or hidden. The local [Pro mode](pro-mode.md) audit log (`~/Jaspers/data/shell.jsonl`) also stays on your machine and is never part of Eye's folder.

## Where it goes

Into `~/Jaspers/data/eye`, one folder per app run, holding that run's frames, a file per note of feedback, and its `events.jsonl`, one line of JSON for each thing that happened. **Settings > Eye > Reveal the folder** opens it: every frame is an ordinary JPEG and every line an ordinary line of JSON, so you can look through exactly what was captured, and **Delete all** removes all of it.

Everything is posted to Jaspers, at `eye.jsprai.com`, as soon as it is whole: a frame moments after it is taken, and the telemetry file in parts as lines are written to it. A frame is deleted here only once the server has taken it, and a server that asks for later is retried, backing off from 30 seconds to an hour; until then it sits in that folder under its caps — the oldest run's folder goes when the queue passes 500 MB or seven days. The telemetry file of the current run stays whole until the app quits, and is sent whole once more at the next launch, which the server treats as nothing new.

What arrives is filed under this install's id, a random id made once and shown in **Settings > Eye**: no name, email, or account goes with it, and nothing ties the id to you unless you tell the team what yours is (for example to look up a session or request immediate deletion via `info@jsprai.com`). Server-side sessions, frames, telemetry, and triage judgments on `eye.jsprai.com` are automatically purged after **30 days**, processed on Google Cloud (including Vertex AI) and TypeSafe under zero-training terms, and are never used to train AI models. Nothing is sent while Eye is off except feedback you send yourself, and nothing asks you for an address or a token: the app knows where to send.

## Settings

| Setting | What it does |
| --- | --- |
| Live feedback sharing | On or off. Default-on for new Jaspers One sign-ins outside the EEA, UK, and Switzerland; default-off for BYOK/local setups, EEA/UK/Switzerland installs, and existing opt-out installs; force-off when `JASPERS_EYE_DISABLED=1`. |
| Captured | Not a setting: frames taken and requests kept since Jaspers started, and what the folder holds now. |
| This install | Not a setting: the id your sessions are filed under. |
| Folder | **Reveal the folder** opens `~/Jaspers/data/eye`. |
| Delete all | Removes every frame and every line, sent or not. While sharing is on, what is captured after it is a session of its own. |

## Turning it off

Press the dot and **Stop Eye**, or set **Live feedback sharing** to off in **Settings > Eye**. The timer is cleared the moment it goes off: no frame is taken and no line is written. What was already captured stays in the folder until you delete it, which **Delete all** does in one press; anything captured while it was on that had not gone yet still goes.
