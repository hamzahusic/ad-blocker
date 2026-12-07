# YouTube Ad Center Auto-Block (Chrome extension) — v1.1.0

When a YouTube video ad starts, it clicks **My Ad Center → Block → Continue → Close** automatically.
You can also run the same steps yourself with the **Block current ad now** button.

## Install / update
1. Open `chrome://extensions` in Chrome and turn on **Developer mode** (top-right).
2. First time: **Load unpacked** → pick this `ad blocker` folder (the one with `manifest.json`).
   Updating: press the reload ↻ button on the extension's card.
3. Pin it: puzzle-piece icon in the toolbar → pin "YouTube Ad Center Auto-Block".

## Use
- Toolbar icon → switch turns automatic blocking on/off (badge shows ON / OFF).
- **Block current ad now** (popup) or **Option+Shift+B** (Windows: Alt+Shift+B) runs the steps on the
  ad that is playing, even when automatic mode is off. If the shortcut doesn't fire, set it at
  `chrome://extensions/shortcuts`.

## When something doesn't work
Every attempt (automatic or button) writes a step-by-step report:
- Popup → **Last attempt** shows each step with ✓ / ✗. **Copy report** copies it as text.
- "Last ad detected" tells you whether the extension noticed an ad at all.
- A message also appears at the bottom-left of the YouTube page after each attempt.
- Console: right-click the page → Inspect → Console → filter for `Ad Center Blocker`.
