# Changelog

## 0.2.0

- Import an SGF record and keep what it says: the root and main-line nodes retain their rules and result, and a new game still starts under Chinese rules.
- Require a bearer token on the local KataGo bridge, printed at launch or set with `KATAGO_TOKEN`. The bridge pins the Host and Origin allowlists, caps request size and concurrency, and replays the submitted moves before analysing.
- Carry the side to move in the position hash, so the repetition check can no longer be bypassed through the previous history truncation.
- Label where each win rate comes from, and add reproducible example positions for a capture in atari and a settled endgame.

Node.js 22 or newer is required. The root `index.html` is the single-file build; run `npm run build` in `src/` after editing the sources.
