# Weiqi · AI opponent with a win-rate estimate chart

Play Go in the browser with a local AI opponent, win-rate estimates, teaching hints, SGF records and endgame scoring. The built-in engine works offline. You can optionally connect a local KataGo bridge.

[简体中文](README.zh-CN.md) · **[Play the demo](https://hhxx6666.github.io/weiqi-ai/)** · [Changelog](CHANGELOG.md) · [MIT](LICENSE) · Node.js 20+ (development only)

![A game in progress: the board, the live win rate and the AI's candidate moves](docs/screenshot.png)

## Features

| | |
| --- | --- |
| **Play** | 9×9, 13×13 and 19×19 boards. The AI answers every move, and you can hand it Black so it opens the game |
| **Win rate** | Estimated Black win rate, labeled by source. Click a point to review that move |
| **Teaching** | With teaching on, every turn is analysed and the recommended point is marked with a short explanation. Practice mode lets you guess first, then compares your pick with the AI's first choice and the opponent's likely reply |
| **Endgame** | After both sides pass twice in a row you move to counting. Click stones to mark or unmark dead groups, then confirm the result — Chinese area scoring with White's komi. Resigning works mid-game too |
| **Records** | SGF import and export, plus step-by-step review. Import follows the main line and preserves the record's rules and result metadata |
| **Resume** | The game autosaves in the browser; return to the same URL to pick it up again |
| **Boost** | Optionally connect KataGo to lift the strength from amateur to professional |

## Quick start

**Just play**: download the repository and open `index.html` in a browser. It is a single file with all scripts and styles inlined — no server needed.

**Develop locally**:

```sh
cd src
npm start
```

The terminal prints the address, `http://127.0.0.1:8080/` by default, and picks another port if that one is taken. The project only uses Node.js built-in modules, so there is no `npm install`.

## Layout

```text
index.html            Single-file build, also the GitHub Pages entry point (do not edit)
src/index.html        Development entry point
src/go-engine.js      Rules, MCTS and win-rate evaluation. window.GoEngine in the browser, require in Node
src/winrate-panel.js  Win-rate panel; mount() it into any container
src/go-record.js      SGF read and write
src/go-ending.js      Dead-stone marking and endgame counting
src/katago-bridge.js  Optional KataGo analysis bridge
src/katago-server.js  Optional local KataGo HTTP service
src/mock-katago.js    Simulated process used by the bridge tests
src/preview-server.cjs   Local preview server
src/build-standalone.cjs Bundles src/ into the single-file page at the repository root
src/test-*.js         Test scripts
```

`index.html` is a build artifact. Make every change in `src/` and rebuild:

```sh
cd src
npm run build
```

CI rebuilds the page, compares it with the committed `index.html`, and fails when the artifact is stale.

Imported SGF games keep their declared rules (`RU`) and result (`RE`) on export. The review header shows the original rule label separately from the app's local replay rules. Replay and scoring use Chinese area scoring and situational superko. New games export `RU[Chinese]`.

## Try two fixed positions

Import these SGFs in the app. The blue series shows local estimates. Orange marks positions actually analyzed by KataGo for an AI move or hint. The chart breaks at a change of source. SGF imports reconstruct the curve with local estimates.

| Position | What to check |
| --- | --- |
| [Capture in atari](examples/capture-in-atari.sgf?raw=1) | Review move 0. In the local engine test at 1,200 visits, Black finds E6, the one liberty of the white stone on D6. The SGF records the capture. |
| [Settled endgame](examples/settled-endgame.sgf?raw=1) | Step to the final move. The local estimate shows about 41% for Black and favors White by 3.5. The SGF result records a Black win by 1.5. `node src/test-ending.cjs` verifies the area count of Black 45 and White 43.5 including komi. |

## Tests

```sh
cd src
npm test
```

Five suites, each also runnable on its own:

| Command | Coverage |
| --- | --- |
| `npm run test:engine` | Rules, captures, suicide, saving groups and counting |
| `npm run test:hints` | Hint cancellation, stale responses, fallback and teaching notes |
| `npm run test:record` | SGF import/export and malformed records |
| `npm run test:ending` | Dead-stone marking helpers and counting |
| `npm run test:katago` | Local HTTP authorization and limits, SGF move validation and KataGo protocol with a simulated process |

## Optional: connect KataGo

The built-in engine works out of the box. For stronger play, get a KataGo build and a `.bin.gz` network that match your machine, plus an analysis config, then start the bridge from `src/`:

```sh
# Windows PowerShell
$env:KATAGO_BIN  = 'C:\KataGo\katago.exe'
$env:KATAGO_MODEL = 'C:\KataGo\network.bin.gz'
$env:KATAGO_CFG  = 'C:\KataGo\analysis.cfg'
node katago-server.js
```

```sh
# macOS / Linux
KATAGO_BIN=/path/to/katago \
KATAGO_MODEL=/path/to/network.bin.gz \
KATAGO_CFG=/path/to/analysis.cfg \
node katago-server.js
```

The bridge prints a randomly generated access token for this launch unless you set `KATAGO_TOKEN`. In another terminal, run `npm start` from `src/` and open the printed preview address. Enter the token on the game page and connect to `http://127.0.0.1:8100`. The game keeps the token in memory until disconnect or refresh. Request a hint to check that the KataGo binary and model are working.

- The bridge listens on loopback and accepts browser requests from `http://127.0.0.1:8080` and `http://localhost:8080` by default. If the preview chooses another port, restart the bridge with `KATAGO_ORIGINS` set to the exact preview origin. Multiple origins are comma-separated. The offline game can still be opened as a file. Use the local preview to connect to KataGo.
- `GET /health` and `POST /analyze` require `Authorization: Bearer <token>`. Analysis accepts two concurrent requests by default and returns `429` when busy. Set `KATAGO_MAX_CONCURRENT` between 1 and 8 or set `KATAGO_TIMEOUT` in milliseconds. The default deadline is 30 seconds. When exceeded, the bridge stops the engine process and starts a fresh one on a later request.
- The app sends the initial setup, initial player, full move sequence, passes and komi. The bridge replays the sequence with the app's rules, using area scoring, situational superko, no suicide and no extra handicap bonus. A KataGo model that reports replacing these rules produces an analysis error. A client with a static position may send `board` and `toMove` to analyze it at turn zero.

- [KataGo releases](https://github.com/lightvector/KataGo/releases)
- [Official networks](https://katagotraining.org/networks/)
- [Example analysis config](https://github.com/lightvector/KataGo/blob/master/cpp/configs/analysis_example.cfg)
- [KataGo analysis protocol](https://github.com/lightvector/KataGo/blob/master/docs/Analysis_Engine.md)

## Known limits

- The built-in engine plays at amateur strength. It is fine for practice and review, not for professional play. Connect KataGo if you need more.
- Opening `index.html` by double-clicking it hits differing browser behaviour around local file storage, so autosave may not resume. Use `npm start` for reliable resume.
- Dead stones are marked by hand at the end — they are not detected automatically.
- The "online" toggle only switches how hints are displayed. Playing another person across devices needs a room service of its own.
- The bridge and the preview server only listen on `127.0.0.1`.

## License

[MIT](LICENSE)
