# Pi Ask Selection

Select an answer in the Pi terminal, press **Alt+E**, and ask about it in a separate floating chat. Follow-ups stay in that chat; closing it does not add turns to the main session. With nothing selected, the subject is the assistant's last answer — **Alt+E**, **Enter**, **Enter** explains what it just said.

> 0.1.0 release candidate. Tested against Pi 1.10.0. Not published to npm yet.

## Try the candidate

Install straight from GitHub — no npm needed:

```sh
pi install git:github.com/Eliclx/pi-ask-selection
```

Pi clones the repository and loads the extension in new sessions, or after `/reload`. Once the package is on npm, `pi install npm:pi-ask-selection` will work as well.

To try it from a checkout instead, run `pi -e ./src/index.ts` for one Pi process. To test package discovery in a separate agent directory (without loading any existing global extensions):

```sh
mkdir -p /tmp/pi-ask-selection-review
PI_CODING_AGENT_DIR=/tmp/pi-ask-selection-review pi install "$PWD"
PI_CODING_AGENT_DIR=/tmp/pi-ask-selection-review pi
```

Sign in using `/login` in the separate agent directory if you want to make real model calls.

## Use

1. Drag across text in Pi's fullscreen transcript, then press **Alt+E** or run **`/ask`**. Or skip the selection: with nothing selected the subject is the assistant's last answer, and **Tab** switches between the selection, the whole message it came from, the last answer, and the output of the last tool call.
2. Press **Enter** with an empty question to get a suggested plain-language explanation. The suggestion is shown in full above the input box: press **Enter** again to send it, or just start typing to replace it with your own question (typing replaces it rather than appending). Once the first turn has completed, blank Enter does not submit.
3. Continue asking in the same box. It grows up to a viewport-dependent height limit, then scrolls.

| Control | Action |
| --- | --- |
| **Alt+M** | Choose an explanation model. The header shows the active model. |
| **Shift+Tab** | Cycle the explanation model's thinking level, exactly like in the main session. The list is the one *this model* supports, and wraps around through `provider default`. A model without reasoning says so instead of cycling. |
| **Alt+T** | Open the thinking-level picker and pick a tier directly. |
| **Alt+V** | Attach the clipboard image to the question, exactly like pi's own paste-image key (pi's binding is honoured too). The image is stored as a temporary file and its path is inserted; it is sent as an image next to your text. |
| **Alt+H** | Hide the overlay without closing it, so the transcript behind it can be read — and, pressed again in the main editor, bring it back. A request in flight keeps running. **Alt+E**, **`/ask`**, or a click on the reminder line restore it too. On wide terminals the `Alt+H hide` label at the right end of the title bar is a button for the same thing. |
| **Esc** | Cancel a streamed answer, or close the idle overlay. If a provider ignores the cancel, a second **Esc** closes the overlay anyway. While waiting, the overlay shows how long the model has been thinking (`thinking 8s · Esc cancels`). |
| **Tab** | Switch what the question is about: selection → whole message → last answer → last tool result (whichever exist), then back. The line above the question box says what is current and what Tab gives next. A pasted passage joins the list in front. |
| **Ctrl+E** | After at least one answer: choose how much of the side chat to insert into the main editor as a draft, without sending it — the last answer only (default), just the code of the last answer (when it has a fenced block; inserted as is, no prose), the whole exchange, or the whole exchange plus the source passage. Before the first answer it does nothing. |
| **Wheel / ↑ / ↓ / PgUp / PgDn / Ctrl+Home / Ctrl+End** | Scroll the answer when it overflows. Scrolling to the bottom resumes following a streaming answer. |
| **Drag the title bar** | Move the overlay in fullscreen mode. It is labelled `draggable`. |

The overlay keeps the source passage, a line naming the subject and what Tab switches to (`subject: selection · Tab: whole message`), and a one-line note of what will be sent (`sent: selection + chat background (~1.9k tokens)`, or `sent: passage + this chat only`) visible above the question box, so you can check before pressing Enter. If the terminal is too small to show the source, Enter is refused until the window is enlarged. When file tools are on, a second line says so (`file tools on: read · list_dir · grep`).

**Subjects.** The most common side questions — *what did it just say?*, *what does this error mean?* — need no selection: the subject defaults to the last answer, one Tab reaches the last tool output. A selection can be widened to the whole message it was copied from. Whatever you pick, the first question of a chat fixes the passage, the background and the system prompt, and later requests never rewrite them, so the provider's prefix cache keeps hitting; a follow-up about a *different* subject carries that passage with the question itself. The subject's own message is left out of the background, so it is not paid for twice. An image attached without choosing a subject is asked about on its own.

**What it sent, and what it cost.** The `sent:` line estimates the request's size before you press Enter (a character-based estimate, not the provider's tokenizer; it helps calibrate `contextMessages`). When the provider reports token usage, it appears under the answer: `~1.2k in (~1k of it cached) · ~340 out`.

**Plain words for errors.** A provider error keeps its own message and gains one line of advice — an image the model cannot read (`Alt+M picks another model`), a prompt that is too long (`Tab picks a smaller subject; contextMessages in ask-selection.json shrinks the background`), a rate limit, missing credentials, a network failure, an unsupported thinking level.

**File tools.** With `tools: true` (the default) the explanation model can call three read-only tools when that helps answer: `read` (a text file as numbered lines, or an image file as an image), `list_dir`, and `grep`. Nothing is executed and nothing is modified. Paths that hold credentials (`~/.ssh`, `~/.aws`, `.git`, `.env*`, key files, `~/.npmrc`, …) are refused before anything is opened, each question gets at most 8 tool calls, and the transcript shows every file the model read (`⤷ read src/a.ts (lines 1–40)`). Relative paths resolve to pi's working directory; on WSL a Windows path such as `E:\dir\file` is read from `/mnt/e/dir/file`.

**Hidden, not closed.** While the overlay is hidden, a reminder line sits above the editor for exactly as long as the overlay is out of sight: `🙈 ask hidden · ✔ new answer: The bug is in utils.ts:42… · Alt+H restores · click to restore`. The middle part follows the hidden chat — `answering… (read src/a.ts)` while a request runs, `✔ new answer:` plus the answer's first line when one landed after you hid the overlay (cut to the width, dropped on a narrow terminal), `⚠ request failed` when it failed, otherwise how many answers it holds — so there is no way to forget the chat. **Alt+H** toggles: it hides from inside the overlay and restores from the main editor (pi gives a focused overlay its keys first, so one press never does both). With nothing hidden, **Alt+H** only says so; **Alt+E** is the opener.

**Images.** Press **Alt+V** to attach the clipboard image, or type the path of any png, jpg, gif or webp file into the question. The path is replaced by the image when the request is sent. With nothing selected, an attached image alone is a valid source. Whether the image can be understood depends on the model: a model without image input will say so or fail, and the overlay shows the provider's error with a line of advice (`Alt+M picks another model`). An image attached while the default subject is active is asked about on its own; press Tab first to ask about an image *and* a passage. Images stay with their question in later requests of the same chat.

**First session.** A shortcut is not in any command list, so the first time pi starts after installation it shows one line saying what **Alt+E** does. A marker file in the agent directory remembers that (`ask-selection.hint-shown`); `startupHint: false` in the config silences it before it ever appears.

**No selection?** Copy the passage, open the overlay, then use your terminal's normal paste action (for example **Ctrl+Shift+V** in Windows Terminal or many Linux terminals, **Cmd+V** on macOS). The first explicit paste becomes the source passage. It is previewed and is **not** submitted until you press Enter. Pi's plain/regular terminal mode uses this path too.

## Models and configuration

The thinking level is shown in the header when one is set (e.g. `glm-5.4 · high`); nothing is shown for the provider default. Shift+Tab and Alt+T both save the choice to the config file.

**The list of levels follows the model.** Different models support different tiers, so the picker is derived from the current model using pi's own rules: a model without reasoning offers only `off`, and `xhigh`/`max` appear only when the model maps them. If you switch to a model that lacks your saved tier, the request is clamped to the nearest supported one instead of failing.

By default the popup uses the main session's current model. Alt+M changes the popup's model immediately and stores the choice in **`~/.pi/agent/ask-selection.json`** (or `ask-selection.json` in the agent directory you chose). It does not change the main session's model. The package directory is not modified. The picker lists the same models as Pi's built-in selector, so a session narrowed with `--models` or `enabledModels` only offers those — plus the main session's current model, which is always included so you can switch back to it.

Example (setting `model` to `current` restores the default):

```json
{
  "model": "current",
  "shortcut": "alt+e",
  "thinkingShortcut": "alt+t",
  "imagePasteShortcut": "alt+v",
  "minimizeShortcut": "alt+h",
  "thinkingLevel": "default",
  "contextMessages": 3,
  "tools": true,
  "startupHint": true
}
```

The opener shortcut defaults to `alt+e` (e for explain). `alt+q` was not used: it is pi's own key on Windows and WSL (restore queued messages), and pi lets an extension take a key over without a word. `alt+a` is WeChat's screenshot key. Use `provider/model-id` for a fixed model, e.g. `zai-coding-cn/glm-5.4` if your Pi catalog includes it. `thinkingLevel` is one of `default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; the tiers a given model actually supports depend on the model (see above). `contextMessages` controls the number of recent text messages included alongside a matched source message. `tools: false` turns the file tools off. `startupHint: false` skips the one-time hint. `imagePasteShortcut` and `minimizeShortcut` change the image-paste key and the hide/restore key (the latter works from the main editor as well). Run `/reload` after editing the file by hand.

## Privacy and compatibility

- On submission, the selected or pasted text and side-conversation turns are sent to the popup's configured model provider. For a Pi transcript selection, the request can also include the matching message and recent text messages. Explicitly pasted passages do **not** include main-session background. Attached images and the contents of files the model reads with its tools are sent as well. The extension reads the clipboard only when you press the image-paste key, and only for an image.
- The extension makes a direct model request with at most three read-only file tools (see *File tools*); no commands are run and nothing is modified. It does not add side turns to the main session history; this does not imply that the model provider retains no data. Closing the overlay discards its in-memory chat. Drafts are only sent to the main session if you submit them yourself.
- Native transcript selection uses an internal Pi fullscreen method. If it changes, open the popup and explicitly paste instead. Terminal mouse and keyboard handling can vary by host and multiplexer.

## Development

Node.js 22.19 or later. Run `npm install`, `npm test`, `npm run typecheck`, and `npm pack --dry-run`.
