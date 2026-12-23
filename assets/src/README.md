# assets/src

README 그림(`assets/*.png`)의 원본이다. 문구는 `content.py`, 색과 간격은 `tokens.css`, 부품은 `components.css`에 있다. 고친 뒤에는 저장소 루트에서 `python3 assets/src/build.py`로 HTML을 만들고 `node assets/src/render.mjs`로 PNG를 다시 만든다(이름을 주면 그 그림만 만든다. 예: `node assets/src/render.mjs architecture`). 렌더는 Chrome 헤드리스를 쓰고, 기본 경로는 macOS의 Google Chrome이다. 다른 곳에 있으면 `CHROME_PATH=<Chrome 실행 파일 경로>`를 붙인다.

The source of the README images (`assets/*.png`). Text is in `content.py`, colors and spacing in `tokens.css`, and components in `components.css`. After editing, run `python3 assets/src/build.py` from the repository root to generate the HTML, then `node assets/src/render.mjs` to regenerate the PNGs (give a name to rebuild only that image, e.g. `node assets/src/render.mjs architecture`). Rendering uses headless Chrome; the default path is Google Chrome on macOS. If Chrome is elsewhere, set `CHROME_PATH=<path to the Chrome executable>`.
