# NavalStrike AI

Play a naval strike game against a built-in gunnery engine or your own AI. Hide a fleet of five ships on a 10×10 grid, call out coordinates, and sink the enemy fleet before yours goes down — every AI call is validated against the squares it has not fired at.

**Live:** https://jctansg.github.io/navalstrike-ai/

## Features
- Built-in local engine (hunt/target gunnery) as a zero-setup fallback — fully playable offline
- Optional AI opponent on any OpenAI-compatible endpoint (BYOK), with configurable model, temperature and API key
- Automatic shot validation: illegal AI calls are refused and the model is re-asked (up to 3 attempts)
- Ship placement by tap, drag or shuffle, with rotate and random-fleet helpers
- Hit/miss/sinking log, fleet status panels, first-shot picker, new game
- Works as a PWA — installable and cached for offline play
- Twelve languages, picked from the language selector in the topbar

## Languages

English, 中文, हिन्दी, Español, Français, Bahasa Indonesia, Português, Русский, العربية, 日本語, 한국어, Tiếng Việt — pick a language in the topbar.

## Play

- Works instantly against the built-in local engine — no setup needed
- Optional AI opponent: OpenAI-compatible endpoint in settings; every AI call is validated against the squares it has not fired at (illegal calls are refused and the model re-asked)
- Key stays in this browser's localStorage (`navalstrike-ai.v1`)

## Run locally

Any static server from the repo root or this folder:

```bash
python3 -m http.server 8000
# → http://localhost:8000/navalstrike-ai/index.html
```

## Structure

```
navalstrike-ai/
├── index.html … vn.html   # one page per language
├── style.css              # all styles
├── app.js                 # game engine + AI logic (ES module)
├── i18n.js                # dictionaries + t()/applyStaticI18n()
├── sw.js                  # service worker (PWA offline cache)
├── manifest.webmanifest   # PWA manifest
└── icon.svg / og-image.png
```

## License

MIT
