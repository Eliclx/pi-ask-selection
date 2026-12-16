# 0.1.0 release review

The package is staged locally, not publicly published. Do not publish before the owner approves the review and license.

## Verified locally

- Strict TypeScript passes against the installed Pi 1.10.0 host packages. Normal registry dependency installation hit network errors; this check used the copies bundled with the installed Pi.
- 40 tests: 25 unit + 14 integration pass, 1 visual snapshot skipped by default (`ASK_SELECTION_SNAPSHOT=1` enables it). The integration tests drive the real Pi fullscreen renderer with a mock model and cover: explicit paste and background isolation, the two-step suggested question (shown, sent, replaced by typing, cleared), recovery after a "terminal too small" refusal and after a failed request, switching the model inside one overlay, the session's scoped model list, Esc cancel (partial answer kept, next question works), Esc twice against a provider that ignores abort, refusing to submit when the source cannot be previewed — including when the terminal was resized since the last repaint, the pasted-text system prompt, the elapsed-time indicator, the Ctrl+E insert menu (all three choices, Esc keeps the overlay), dragging, and overflow.
- The last `npm pack` predates the current `src/`; **re-pack and re-verify the artifact before publishing** (see the checklist).
- `npm run typecheck` resolves `@types/node` to the copy bundled with the installed Pi (26.x), not the 22.19.0 declared in `devDependencies`, because a normal `npm install` is blocked by network errors here. The published package must be type-checked against the declared versions in a clean install.

## Independent review and what changed

An independent reviewer found no blockers and six issues. All six were addressed:

1. Fragile overlay-positioning dependency and unpinned host range — `peerDependencies` are now `^1.10.0`.
2. Untested paths — model switch inside one overlay and Esc/abort now have tests.
3. Esc could not exit when a provider ignores the abort signal — a second Esc now closes the overlay.
4. Model picker ignored the session's `--models` scope — it now uses `ctx.scopedModels` when set.
5. Source preview and privacy hint vanished on small terminals — the hint is always kept, and submission is refused when the source cannot be shown.
6. System prompt claimed a conversation context for pasted text — pasted sources get their own prompt.

**One reviewer suggestion was rejected after a measurement.** It proposed also passing `overlayOptions` as a function so either host semantics would work. A probe against Pi 1.10.0 showed that the function form is ignored on this path: the overlay rendered at full width and column 0, and dragging stopped working. The extension therefore passes the options object directly and relies on Pi reading its getters each frame. This is the one piece of undocumented host behaviour the package depends on; it is covered by the drag integration test, which will fail if a future Pi release changes it.

## Second independent review (after the UI changes)

A second reviewer, given no context, found **one blocker** and several stale artefacts. All verified against the code before acting:

1. **Blocker — a dead Enter after an error.** Blank Enter on the first turn was gated on there being no error, but errors were only cleared on submit/paste/picker. After a "terminal too small" refusal or a failed request the hint still said "Enter to explain" while Enter did nothing. While reproducing it, a worse variant surfaced: on a tiny terminal the box never laid out, so the "can the source be shown" flag kept its initial `true` and the suggested question appeared — with the source invisible. Fixed by computing the guard at submit time from the terminal size (`canPreviewSource`) instead of trusting the last repaint, and by letting blank Enter clear the error. Two regression tests cover both paths.
2. `surface_paint.ts` had lost its unit tests when the shadow tests were removed. Restored, plus a CJK/APC case; the zero-width regex now also matches APC runs.
3. README inaccuracies fixed: the current model is always present in the picker even under `--models`; the scroll row now lists ↑/↓/Ctrl+Home/Ctrl+End; Ctrl+E does nothing before the first answer.
4. Stale counts in this file corrected (above).

Known and left as-is: Ctrl+C on the idle box does nothing (it is swallowed by the input). Making it close the overlay is a behaviour decision for the owner, not a bug fix.

Not verified by anyone yet: real terminal behaviour (IME, tmux, Windows Terminal, Alt-key delivery) and real provider behaviour.

## Before publication

- [x] License: MIT, holder `Eliclx`. `LICENSE` is included and `package.json` declares it.
- [ ] Confirm public package name and GitHub repository; add npm `repository` metadata.
- [ ] Try fullscreen selection and regular-mode paste in Windows Terminal; check IME, tmux, and Alt-key delivery on the terminal configurations claimed in documentation.
- [ ] Record a short demo with dummy text. Never capture personal workspace paths, conversations, or provider credentials.
- [ ] Recheck the final npm tarball after adding the approved license and metadata. Do not include config, auth, sessions, `.pi`, or dev dependencies.
- [ ] After explicit approval: create the public repository, tag the reviewed version, and publish to npm. The `pi-package` keyword makes the npm release eligible for the Pi gallery.
