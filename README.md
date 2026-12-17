# Pi Ask Selection

Select an answer in the Pi terminal, press **Alt+Q**, and ask about it in a separate floating chat. Follow-ups stay in that chat; closing it does not add turns to the main session.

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

1. Drag across text in Pi's fullscreen transcript, then press **Alt+Q** or run **`/ask`**.
2. Press **Enter** with an empty question to get a suggested plain-language explanation. The suggestion is shown in full above the input box: press **Enter** again to send it, or just start typing to replace it with your own question (typing replaces it rather than appending). Once the first turn has completed, blank Enter does not submit.
3. Continue asking in the same box. It grows up to a viewport-dependent height limit, then scrolls.

| Control | Action |
| --- | --- |
| **Alt+M** | Choose an explanation model. The header shows the active model. |
| **Shift+Tab** | Cycle the explanation model's thinking level, exactly like in the main session. The list is the one *this model* supports, and wraps around through `provider default`. A model without reasoning says so instead of cycling. |
| **Alt+T** | Open the thinking-level picker and pick a tier directly. |
| **Esc** | Cancel a streamed answer, or close the idle overlay. If a provider ignores the cancel, a second **Esc** closes the overlay anyway. While waiting, the overlay shows how long the model has been thinking (`thinking 8s · Esc cancels`). |
| **Ctrl+E** | After at least one answer: choose how much of the side chat to insert into the main editor as a draft, without sending it — the last answer only (default), the whole exchange, or the whole exchange plus the source passage. Before the first answer it does nothing. |
| **Wheel / ↑ / ↓ / PgUp / PgDn / Ctrl+Home / Ctrl+End** | Scroll the answer when it overflows. Scrolling to the bottom resumes following a streaming answer. |
| **Drag the title bar** | Move the overlay in fullscreen mode. It is labelled `draggable`. |

The overlay keeps the source passage and a one-line note of what will be sent (`sent: selection + chat background`, or `sent: passage + this chat only`) visible above the question box, so you can check before pressing Enter. If the terminal is too small to show the source, Enter is refused until the window is enlarged.

**No selection?** Copy the passage, open the overlay, then use your terminal's normal paste action (for example **Ctrl+Shift+V** in Windows Terminal or many Linux terminals, **Cmd+V** on macOS). The first explicit paste becomes the source passage. It is previewed and is **not** submitted until you press Enter. Pi's plain/regular terminal mode uses this path too.

## Models and configuration

The thinking level is shown in the header when one is set (e.g. `glm-5.4 · high`); nothing is shown for the provider default. Shift+Tab and Alt+T both save the choice to the config file.

**The list of levels follows the model.** Different models support different tiers, so the picker is derived from the current model using pi's own rules: a model without reasoning offers only `off`, and `xhigh`/`max` appear only when the model maps them. If you switch to a model that lacks your saved tier, the request is clamped to the nearest supported one instead of failing.

By default the popup uses the main session's current model. Alt+M changes the popup's model immediately and stores the choice in **`~/.pi/agent/ask-selection.json`** (or `ask-selection.json` in the agent directory you chose). It does not change the main session's model. The package directory is not modified. The picker lists the same models as Pi's built-in selector, so a session narrowed with `--models` or `enabledModels` only offers those — plus the main session's current model, which is always included so you can switch back to it.

Example (setting `model` to `current` restores the default):

```json
{
  "model": "current",
  "shortcut": "alt+q",
  "thinkingShortcut": "alt+t",
  "thinkingLevel": "default",
  "contextMessages": 3
}
```

The opener shortcut defaults to `alt+q` (q for question); `alt+a` was deliberately avoided because WeChat uses it for screenshots. Use `provider/model-id` for a fixed model, e.g. `zai-coding-cn/glm-5.4` if your Pi catalog includes it. `thinkingLevel` is one of `default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; the tiers a given model actually supports depend on the model (see above). `contextMessages` controls the number of recent text messages included alongside a matched source message. Run `/reload` after editing the file by hand.

## Privacy and compatibility

- On submission, the selected or pasted text and side-conversation turns are sent to the popup's configured model provider. For a Pi transcript selection, the request can also include the matching message and recent text messages. Explicitly pasted passages do **not** include main-session background. The extension does not read the clipboard itself.
- The extension makes a direct model request without tools. It does not add side turns to the main session history; this does not imply that the model provider retains no data. Closing the overlay discards its in-memory chat. Drafts are only sent to the main session if you submit them yourself.
- Native transcript selection uses an internal Pi fullscreen method. If it changes, open the popup and explicitly paste instead. Terminal mouse and keyboard handling can vary by host and multiplexer.

## Development

Node.js 22.19 or later. Run `npm install`, `npm test`, `npm run typecheck`, and `npm pack --dry-run`.
