# Changelog

## [0.1.0]

- Subjects beyond the selection: with nothing selected the subject is the assistant's last answer, and **Tab** cycles selection → whole message → last answer → last tool output. The first question fixes the passage, background and system prompt for the chat (prefix cache intact); a follow-up about another subject carries that passage itself. A pasted passage joins the cycle.
- Ctrl+E offers *the code in the last answer* when it has a fenced block, inserted as is.
- The `sent:` line estimates the request's tokens; the provider's usage shows under the answer when reported.
- Provider errors gain one line of advice (image not supported → Alt+M, prompt too long → Tab / `contextMessages`, rate limit, credentials, network, thinking level).
- The reminder line shows the new answer's first line (`✔ new answer: …`) and says `⚠ request failed` for a failed request.
- A one-time hint on the first session says what the opener does (`startupHint: false` skips it).
- Fixed: images attached to a question were dropped from the context on follow-up requests.
- Read-only file tools for the side chat: `read` (text and image files), `list_dir`, `grep`. Credential paths are refused, each question gets at most 8 calls, and the transcript lists what was read. On by default; `tools: false` turns them off.
- Images: **Alt+V** attaches the clipboard image like pi's own editor; image paths in a question are sent as images. With nothing selected, an image alone is a valid source.
- **Alt+H** is a toggle: it hides the overlay without closing it and, pressed again in the main editor, brings it back with its chat intact (**Alt+E** and `/ask` still restore too). While hidden, a reminder line above the editor — `🙈 ask hidden · ✔ new answer · Alt+H restores · click to restore` — follows the hidden chat and can be clicked to restore.
- Default shortcut is **Alt+E** (e for explain), plus the `/ask` command. `alt+q` is pi's own key on Windows and WSL (restore queued messages) and `alt+a` is WeChat's screenshot key, so neither is used; a test checks the global defaults against pi's keybindings for both platform sets.
- First release candidate: floating, draggable selection Q&A with multi-turn streaming that stays out of the main session.
- Added one-key explanation, explicit paste for missing selections, and a source-scope hint before submission.
- Model settings are stored in the user's Pi agent directory; the default follows the current main model.
- Quick explain is now a two-step, editable suggestion instead of a hidden fixed prompt.
- Ctrl+E offers a choice of how much to carry back into the main editor; the default remains the last answer only.
- Waiting indicator shows elapsed time and the cancel hint.
- Thinking level for the explanation model: Shift+Tab cycles it (pi's own key, honoured if remapped) and Alt+T opens a picker. The list is derived from the current model with pi's rules, so it changes when the model changes; a saved tier is clamped to the nearest supported one on a model that lacks it.
- The overlay is drawn on an opaque surface with an accent border, so it stands out from the transcript behind it. Colours come from the active theme; no hardcoded values.
- Submitting is refused when the terminal is too small to show the source — now also when the terminal was resized since the last repaint — and blank Enter recovers after an error.
- English interface and prompts. Licensed under MIT.
