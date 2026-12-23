// Builds the static demo of the viewer: index.html with ready-made server answers, for a host that
// only serves files (GitHub Pages).
//
//   java -jar target/delta-gerber-*-jar-with-dependencies.jar      (in another terminal)
//   node demo/build.mjs <output directory> [http://localhost:9380]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const web = path.join(root, 'src/main/resources/web');
const [out, server = 'http://localhost:9380'] = process.argv.slice(2);
if (!out) throw new Error('usage: node demo/build.mjs <output directory> [server url]');

/** The files of a ZIP, by its central directory. */
function unzip(file) {
    const b = fs.readFileSync(file), files = [];
    const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    let p = b.readUInt32LE(end + 16);
    for (let n = b.readUInt16LE(end + 10); n > 0; n--) {
        const size = b.readUInt32LE(p + 20), nameLen = b.readUInt16LE(p + 28), at = b.readUInt32LE(p + 42);
        const name = b.toString('utf8', p + 46, p + 46 + nameLen);
        const start = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
        const data = b.subarray(start, start + size);
        if (!name.endsWith('/')) {
            files.push({name: path.basename(name),
                content: (b.readUInt16LE(p + 10) === 8 ? zlib.inflateRawSync(data) : data).toString('utf8')});
        }
        p += 46 + nameLen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    }
    return files;
}

const withTypes = files => files
    .filter(f => !/\.(txt|rpt|json)$/i.test(f.name) || f.content.includes('M48'))
    .filter(f => !/^LICENSE$/i.test(f.name))
    .map(f => ({...f, fileType: /\.(exc|drd|drl|txt)$/i.test(f.name) ? 'drill' : 'gerber'}));

/** A Gerber file stepped and repeated: cols x rows copies, dx and dy apart in the file's unit. */
function panelGerber(text, cols, rows, dx, dy) {
    const body = text.search(/^(G(?!04)\d|D\d|X|Y)/m);     // the first line that is not header: regions may precede any D code
    return text.slice(0, body) + `%SRX${cols}Y${rows}I${dx}J${dy}*%\n`
        + text.slice(body).replace(/M02\*\s*\d*\s*$/, '%SR*%\nM02*\n');
}

/** An Excellon file in 2.3 inches, leading zeros kept, with every tool's work repeated. */
function panelDrill(text, cols, rows, dx, dy) {
    const [head, work] = text.split(/^%\r?\n/m);
    const lines = work.split(/\r?\n/).filter(l => l && l !== 'M30');
    const mil = s => Number(s.padEnd(5, '0'));
    const tools = [];
    let before = [];
    for (const l of lines) {
        if (/^T\d+$/.test(l)) tools.push({tool: l, work: []});
        else if (tools.length) tools.at(-1).work.push(l);
        else before.push(l);
    }
    const res = [...before];
    let x = 0, y = 0;
    for (const t of tools) {
        const absolute = t.work.map(l => {
            const m = l.match(/^(G0[01])?(?:X(\d+))?(?:Y(\d+))?$/);
            if (!m || (m[2] === undefined && m[3] === undefined)) return l;
            if (m[2] !== undefined) x = mil(m[2]);
            if (m[3] !== undefined) y = mil(m[3]);
            return {g: m[1] || '', x, y};
        });
        res.push(t.tool);
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) for (const l of absolute) {
            const at = (v, d) => String(Math.round(v + d * 1000)).padStart(5, '0');
            res.push(typeof l === 'string' ? l : `${l.g}X${at(l.x, c * dx)}Y${at(l.y, r * dy)}`);
        }
    }
    return head + '%\n' + res.join('\n') + '\nM30\n';
}

const nucleo = withTypes(unzip(path.join(web, 'nucleo-l031k6-example.zip')));
const PANEL = [4, 3, 0.83, 2.08];
const boards = [
    {id: 'nucleo', title: 'Nucleo (small)', files: nucleo},
    {id: 'arduino', title: 'Arduino Uno', files: withTypes(unzip(path.join(root, 'testdata/arduino-uno.zip')))},
    {id: 'panel', title: 'Panel of 12 (large)', files: nucleo.map(f => ({...f, name: 'panel ' + f.name,   // the demo tells boards apart by file names
        content: (f.fileType === 'drill' ? panelDrill : panelGerber)(f.content, ...PANEL)}))},
];

async function render(files, options) {
    const parts = files.flatMap(f => {
        const content = Buffer.from(f.content, 'utf8');
        return [Buffer.from(`FILE\t${f.name}\t${f.fileType}\tAUTO\t${content.length}\t\n`), content, Buffer.from('\n')];
    });
    parts.push(Buffer.from(`OPTIONS\t${options}\n`));
    const resp = await fetch(server + '/api/gerber/render', {method: 'POST', body: Buffer.concat(parts)});
    if (!resp.ok) throw new Error(`${options}: ${resp.status} ${await resp.text()}`);
    return resp.text();
}

fs.mkdirSync(out, {recursive: true});
for (const board of boards) {
    const dir = path.join(out, 'boards', board.id);
    fs.mkdirSync(dir, {recursive: true});
    for (const [name, options] of [['svg', 'renderer=svg\tanalysis=later'],
        ['webgl', 'renderer=webgl\tanalysis=later'], ['analysis', 'analysis=only']]) {
        const json = await render(board.files, options);
        fs.writeFileSync(path.join(dir, name + '.json'), json);
        console.log(board.id, name, (json.length / 1e6).toFixed(1) + ' MB,',
            (zlib.gzipSync(json).length / 1e6).toFixed(1) + ' MB gzipped');
    }
}
const list = boards.map(b => ({id: b.id, title: b.title,
    files: b.files.map(f => ({name: f.name, fileType: f.fileType}))}));
fs.writeFileSync(path.join(out, 'boards.js'), `window.DEMO_BOARDS = ${JSON.stringify(list, null, 1)};\n`);
fs.copyFileSync(path.join(web, 'delta-gerber-gl.js'), path.join(out, 'delta-gerber-gl.js'));
fs.copyFileSync(path.join(here, 'demo.js'), path.join(out, 'demo.js'));
fs.writeFileSync(path.join(out, '.nojekyll'), '');
fs.writeFileSync(path.join(out, 'index.html'), fs.readFileSync(path.join(web, 'index.html'), 'utf8')
    .replace('</head>', '<script src="boards.js"></script>\n<script src="demo.js"></script>\n</head>'));
