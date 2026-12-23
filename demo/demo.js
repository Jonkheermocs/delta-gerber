// Runs the viewer without its server: requests are answered from files that build.mjs made, and a
// bar offers the boards there are and a measurement of the two renderers. Loaded before the viewer.
(() => {
    window.GERBER_API_BASE = 'demo-api';
    const boards = window.DEMO_BOARDS;
    const realFetch = window.fetch.bind(window);
    const key = names => [...names].sort().join('\n');

    window.fetch = async (url, options) => {
        if (!String(url).startsWith('demo-api/')) return realFetch(url, options);
        const action = String(url).slice('demo-api/'.length);
        const body = options && options.body ? await options.body.text() : '';
        const files = [...body.matchAll(/^FILE\t([^\t]+)\t\w+\t(\w+)\t/gm)];
        const board = boards.find(b => key(b.files.map(f => f.name)) === key(files.map(m => m[1])));
        const wanted = (body.match(/^OPTIONS\t(.*)$/m) || ['', ''])[1];
        const name = wanted.includes('analysis=only') ? 'analysis' : wanted.includes('renderer=webgl') ? 'webgl' : 'svg';
        if (!board || action !== 'render' || files.some(m => m[2] !== 'AUTO')) {
            return new Response('{"error":"The demo page only has its own boards."}', {status: 400});
        }
        return realFetch(`boards/${board.id}/${name}.json`, options.signal ? {signal: options.signal} : {});
    };

    document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        // What needs the server: opening files, exports, and changing what a layer is.
        style.textContent = `
            .upload-btn, .example-btn, .app-version, #drop-zone, #recent-section,
            #png-top-btn, #png-bot-btn, #step-btn { display: none !important; }
            #layer-list select { pointer-events: none; }
            #demo-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 8px 14px;
                background: var(--bg-input); border-bottom: 1px solid var(--border); font-size: 0.8125rem; }
            #demo-bar button { font: inherit; color: var(--fg); background: none; border: 1px solid var(--border);
                border-radius: 8px; padding: 5px 10px; cursor: pointer; }
            #demo-bar button[aria-pressed="true"], #demo-measure { background: #2b7fd0 !important; color: #fff !important; }
            #demo-bar button:disabled { opacity: 0.5; cursor: default; }
            #demo-bar a { color: inherit; }
            #demo-result { color: var(--fg-muted); }`;
        document.head.append(style);

        const bar = document.createElement('div');
        bar.id = 'demo-bar';
        bar.innerHTML = '<span>Board:</span>'
            + boards.map(b => `<button type="button" data-board="${b.id}">${b.title}</button>`).join('')
            + '<button type="button" id="demo-measure">Compare speed</button>'
            + '<a href="https://github.com/Jonkheermocs/delta-gerber/blob/webgl-renderer/demo/README.md">About</a>'
            + '<span id="demo-result" role="status">Zoom and drag, then switch SVG / WebGL at the top right.</span>';
        document.querySelector('.main-container').before(bar);
        const result = bar.querySelector('#demo-result');
        const busy = on => bar.querySelectorAll('button').forEach(b => { b.disabled = on; });

        async function open(board) {
            busy(true);
            bar.querySelectorAll('[data-board]').forEach(b =>
                b.setAttribute('aria-pressed', String(b.dataset.board === board.id)));
            try {
                document.getElementById('drop-zone').classList.add('hidden');
                document.getElementById('loading-status').textContent = `Loading ${board.title}...`;
                loading.classList.remove('hidden');
                projectName = board.title;
                projectFiles = board.files.map(f => ({...f, content: '', layerType: null, layerNumber: null, userTyped: false}));
                await renderFromFiles(projectFiles);
            } catch (e) {
                result.textContent = 'Could not load the board: ' + e.message;
            } finally {
                loading.classList.add('hidden');
                busy(false);
            }
        }

        const nextFrame = () => new Promise(requestAnimationFrame);

        /** Zoom in and out for a few seconds along the same path, and time every frame. */
        async function measure() {
            const rect = svgContainer.getBoundingClientRect(), x = rect.width / 2, y = rect.height / 2;
            fitToView();
            const fit = scale;
            for (let i = 0; i < 5; i++) await nextFrame();
            const start = performance.now(), gaps = [];
            let last = start;
            while (last - start < 4000) {
                zoomAbout(x, y, fit * Math.pow(6, 0.5 - 0.5 * Math.cos((last - start) / 4000 * 4 * Math.PI)));
                await nextFrame();
                const now = performance.now();
                gaps.push(now - last);
                last = now;
            }
            fitToView();
            return {fps: gaps.length / (last - start) * 1000, slowest: Math.max(...gaps)};
        }

        async function compare() {
            busy(true);
            const before = rendererChoice, text = [];
            try {
                switchView('layers');
                for (const r of ['svg', 'webgl']) {
                    result.textContent = `Measuring ${r === 'svg' ? 'SVG' : 'WebGL'}...`;
                    await setRenderer(r);
                    if (rendererChoice !== r) throw new Error(r + ' is not available in this browser');
                    const m = await measure();
                    text.push(`${r === 'svg' ? 'SVG' : 'WebGL'}: ${m.fps.toFixed(m.fps < 10 ? 1 : 0)} frames/s, `
                        + `slowest frame ${Math.round(m.slowest)} ms`);
                }
                result.textContent = text.join('  |  ');
            } catch (e) {
                result.textContent = 'Could not compare: ' + e.message;
            } finally {
                await setRenderer(before);
                busy(false);
            }
        }

        bar.addEventListener('click', e => {
            const b = e.target.closest('button');
            if (!b) return;
            if (b.id === 'demo-measure') compare();
            else open(boards.find(x => x.id === b.dataset.board));
        });
        // The viewer takes dropped ZIPs; without a server there is nothing to do with one.
        for (const type of ['dragover', 'drop']) {
            document.addEventListener(type, e => { e.preventDefault(); e.stopPropagation(); }, true);
        }
        open(boards.at(-1));
    });
})();
