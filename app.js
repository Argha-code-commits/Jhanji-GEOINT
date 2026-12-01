"use strict";

/* ============================================================
   JHANJI GEOINT — Local WebGIS (no GeoServer)
   Leaflet + geotiff.js + proj4 + shpjs + Chart.js
   Each raster is read once and drawn pixel by pixel in the
   browser (nearest neighbour, so values are never blended).
   ============================================================ */

const $ = id => document.getElementById(id);
const fmt = (v, d = 2) => Number.isFinite(v) ? v.toLocaleString("en-IN", { maximumFractionDigits: d }) : "—";
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const layerById = id => CONFIG.layers.find(l => l.id === id);

const state = {
    activeRaster: null,      // id of the raster chosen on the basin map
    rasterRequest: 0,        // stops a slow earlier load replacing a newer choice
    opacity: 0.85,
    basinBuffer: null, bufferArmed: false, basinMarker: null,
    waterMode: "identify", ndti: null, ndtiLayer: null, ndtiHidden: new Set(),
    waterShapes: [], waterFitted: false,
    userMarks: []
};

let mapBasin, mapWater;
const rasterPromises = {};   // id -> Promise of raster data
const rasterLayers = {};     // id -> Leaflet layer
const vectorPromises = {};   // id -> Promise of GeoJSON
const vectorLayers = {};     // "map:id" -> Leaflet layer
const charts = {};
const chartConfigs = {};       // kept so charts can be redrawn on theme change


/* ======================== GENERAL ========================== */

function showToast(message) {
    const t = $("toast");
    t.textContent = message;
    t.classList.add("show");
    clearTimeout(t.timer);
    t.timer = setTimeout(() => t.classList.remove("show"), 4000);
}

/* One failing feature must never stop the rest of the dashboard */
function safe(label, fn) {
    const fail = error => { console.error(label, error); showToast(label + ": " + error.message); };
    try {
        const out = fn();
        if (out && out.catch) return out.catch(fail);
        return out;
    } catch (error) { fail(error); }
}

async function fetchFile(path, type = "arrayBuffer") {
    const response = await fetch(path);
    if (!response.ok) throw new Error(`File not found (${response.status}): ${path}`);
    return response[type]();
}


/* ======================== PROJECTION ======================= */

function crsName(epsg) {
    const name = "EPSG:" + epsg;
    if (!proj4.defs(name)) {
        let def = null;
        if (epsg > 32600 && epsg <= 32660) def = `+proj=utm +zone=${epsg - 32600} +datum=WGS84 +units=m +no_defs`;
        if (epsg > 32700 && epsg <= 32760) def = `+proj=utm +zone=${epsg - 32700} +south +datum=WGS84 +units=m +no_defs`;
        if (!def) throw new Error(`Unsupported raster CRS ${name}. Re-export as WGS 84 / UTM 46N (EPSG:32646).`);
        proj4.defs(name, def);
    }
    return name;
}

/* lon/lat -> project metres (UTM 46N) */
const toMetres = lonlat => proj4("EPSG:4326", crsName(CONFIG.projectEpsg), [lonlat[0], lonlat[1]]);


/* ======================== MAPS ============================= */

function createMap(elementId) {
    const map = L.map(elementId, { maxZoom: 20, zoomSnap: 0.25 }).setView(CONFIG.mapCenter, CONFIG.mapZoom);

    const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",
        { attribution: "&copy; OpenStreetMap contributors", maxNativeZoom: 19, maxZoom: 20, className: "tiles-osm" });
    const imagery = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        { attribution: "Imagery &copy; Esri and contributors", maxNativeZoom: 18, maxZoom: 20 });
    osm.addTo(map);
    L.control.layers({ "Street map": osm, "Satellite imagery": imagery, "No basemap": L.layerGroup() }, null,
        { position: "topright" }).addTo(map);
    L.control.scale({ imperial: false, position: "bottomright" }).addTo(map);

    /* Fixed drawing order: raster < fishnet < basin < streams < river < highlights */
    [["raster", 250], ["grid", 410], ["basin", 420], ["stream", 430], ["river", 440], ["marks", 460]].forEach(([name, z]) => {
        map.createPane(name).style.zIndex = z;
    });
    return map;
}


/* ======================== RASTER READING =================== */

async function readRaster(file) {
    const path = CONFIG.folders.rasters + file;
    const buffer = await fetchFile(path);

    const magic = new Uint8Array(buffer, 0, 2);
    if (!((magic[0] === 73 && magic[1] === 73) || (magic[0] === 77 && magic[1] === 77)))
        throw new Error(`${file} is not a TIFF file. Check that you did not rename a .tif.xml or .aux file.`);

    const tiff = await GeoTIFF.fromArrayBuffer(buffer);
    const image = await tiff.getImage();
    const width = image.getWidth(), height = image.getHeight();
    if (width * height > 80e6) throw new Error(`${file} is too large for a browser (${width}×${height}). Clip or resample it.`);
    const data = (await image.readRasters({ samples: [0] }))[0];
    const keys = image.getGeoKeys() || {};
    const fd = image.fileDirectory;
    const notes = [];

    /* Georeferencing: GeoTIFF tags first, then the .tfw world file */
    let x0, y0, dx, dy;
    try {
        const origin = image.getOrigin(), res = image.getResolution();
        [x0, y0] = origin; dx = res[0]; dy = -res[1];
        if (keys.GTRasterTypeGeoKey === 2) { x0 -= dx / 2; y0 += dy / 2; }
    } catch (e) {
        const tfw = (await fetchFile(path.replace(/\.tiff?$/i, ".tfw"), "text")).trim().split(/\s+/).map(Number);
        if (tfw[1] !== 0 || tfw[2] !== 0) throw new Error(file + " is rotated; re-export it north-up.");
        dx = tfw[0]; dy = -tfw[3]; x0 = tfw[4] - dx / 2; y0 = tfw[5] + dy / 2;
        notes.push("Georeference taken from the .tfw file.");
    }
    if (!(dx > 0 && dy > 0)) throw new Error(file + " is not north-up; re-export it.");

    let epsg = keys.ProjectedCSTypeGeoKey || keys.GeographicTypeGeoKey;
    if (!epsg || epsg === 32767) {
        epsg = (Math.abs(x0) <= 180 && Math.abs(y0) <= 90) ? 4326 : CONFIG.projectEpsg;
        notes.push(`No EPSG code in file; assumed EPSG:${epsg}. Check alignment against the basin.`);
    }
    const geographic = epsg === 4326;
    const crs = geographic ? "EPSG:4326" : crsName(epsg);

    const gdal = image.getGDALNoData();
    let noData = gdal === null ? null : Number(gdal);
    if (noData !== null && data instanceof Float32Array) noData = Math.fround(noData);
    if (noData === null) notes.push("No NoData value declared in the TIFF.");

    /* latitude/longitude extent (edges sampled because UTM edges curve) */
    const toLL = proj4(crs, "EPSG:4326");
    const bounds = L.latLngBounds([]);
    for (let i = 0; i <= 10; i++) {
        const X = x0 + dx * width * i / 10, Y = y0 - dy * height * i / 10;
        [[X, y0], [X, y0 - dy * height], [x0, Y], [x0 + dx * width, Y]].forEach(p => {
            const q = toLL.forward(p); bounds.extend([q[1], q[0]]);
        });
    }

    return {
        file, data, width, height, x0, y0, dx, dy, epsg, crs, geographic, noData, notes, bounds,
        colorMap: fd.ColorMap || null,
        toSrc: proj4("EPSG:4326", crs), toLL
    };
}

function makeValidator(r, layer) {
    return v => Number.isFinite(v) && v !== r.noData && Math.abs(v) < 1e30 &&
        v !== -9999 && v !== -32768 && v !== -32767 &&
        (layer.validMin === undefined || v >= layer.validMin) &&
        (layer.validMax === undefined || v <= layer.validMax);
}

function pixelAreaM2(r, row) {
    if (!r.geographic) return r.dx * r.dy;
    const lat = (r.y0 - (row + 0.5) * r.dy) * Math.PI / 180;
    return r.dx * r.dy * 111320 * 111320 * Math.cos(lat);
}

/* centre of a cell as [lat, lon] */
function cellLatLng(r, col, row) {
    const p = r.toLL.forward([r.x0 + (col + 0.5) * r.dx, r.y0 - (row + 0.5) * r.dy]);
    return [p[1], p[0]];
}

function cellAt(r, latlng) {
    const p = r.toSrc.forward([latlng.lng, latlng.lat]);
    return { col: Math.floor((p[0] - r.x0) / r.dx), row: Math.floor((r.y0 - p[1]) / r.dy), X: p[0], Y: p[1] };
}

/* visit every cell whose centre lies inside a circle (radius in metres) */
function forCellsInCircle(r, latlng, radius, callback) {
    const c = cellAt(r, latlng);
    const mx = r.geographic ? 111320 * Math.cos(latlng.lat * Math.PI / 180) : 1;
    const my = r.geographic ? 111320 : 1;
    const nx = Math.ceil(radius / (r.dx * mx)), ny = Math.ceil(radius / (r.dy * my));
    for (let row = Math.max(0, c.row - ny); row <= Math.min(r.height - 1, c.row + ny); row++) {
        const ry = (r.y0 - (row + 0.5) * r.dy - c.Y) * my;
        for (let col = Math.max(0, c.col - nx); col <= Math.min(r.width - 1, c.col + nx); col++) {
            const rx = (r.x0 + (col + 0.5) * r.dx - c.X) * mx;
            if (rx * rx + ry * ry <= radius * radius) callback(row * r.width + col, row, col);
        }
    }
}


/* ======================== RASTER DRAWING =================== */

const hexToRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));

function rampRGB(ramp, t) {
    t = Math.max(0, Math.min(1, t));
    const pos = t * (ramp.length - 1), i = Math.min(Math.floor(pos), ramp.length - 2), f = pos - i;
    const a = hexToRgb(ramp[i]), b = hexToRgb(ramp[i + 1]);
    return [0, 1, 2].map(k => Math.round(a[k] + (b[k] - a[k]) * f));
}

/* A Leaflet tile layer that colours one raster. color(value, index) -> [r,g,b] or null */
const PixelLayer = L.GridLayer.extend({
    initialize(raster, color, options) {
        this.raster = raster; this.color = color;
        L.setOptions(this, options);
    },
    createTile(coords) {
        const size = this.getTileSize().x, canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext("2d"), img = ctx.createImageData(size, size);
        const r = this.raster, step = 16, n = size / step + 1;

        /* reproject a coarse mesh, then interpolate between mesh points (fast) */
        const mesh = new Float64Array(n * n * 2);
        for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
            const ll = this._map.unproject([coords.x * size + i * step, coords.y * size + j * step], coords.z);
            const p = r.toSrc.forward([ll.lng, ll.lat]);
            const k = (j * n + i) * 2;
            mesh[k] = (p[0] - r.x0) / r.dx; mesh[k + 1] = (r.y0 - p[1]) / r.dy;
        }
        const cellsPerPixel = Math.abs(mesh[2] - mesh[0]) / step;
        /* when zoomed far out, thin features (NDTI river) are searched within each screen pixel */
        const sub = this.options.keepThin ? Math.min(4, Math.max(1, Math.ceil(cellsPerPixel))) : 1;
        const order = [...Array(sub).keys()].map(s => (s + 0.5) / sub);

        for (let py = 0; py < size; py++) {
            const j = Math.floor(py / step), fy0 = py / step - j;
            for (let px = 0; px < size; px++) {
                const i = Math.floor(px / step), fx0 = px / step - i;
                let rgb = null;
                for (let a = 0; a < sub && !rgb; a++) for (let b = 0; b < sub && !rgb; b++) {
                    const fx = fx0 + order[b] / step, fy = fy0 + order[a] / step;
                    const k = (j * n + i) * 2, m = k + n * 2;
                    const col = Math.floor((mesh[k] * (1 - fx) + mesh[k + 2] * fx) * (1 - fy) + (mesh[m] * (1 - fx) + mesh[m + 2] * fx) * fy);
                    const row = Math.floor((mesh[k + 1] * (1 - fx) + mesh[k + 3] * fx) * (1 - fy) + (mesh[m + 1] * (1 - fx) + mesh[m + 3] * fx) * fy);
                    if (col < 0 || row < 0 || col >= r.width || row >= r.height) continue;
                    const index = row * r.width + col;
                    rgb = this.color(r.data[index], index);
                }
                if (!rgb) continue;
                const o = (py * size + px) * 4;
                img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2]; img.data[o + 3] = 255;
            }
        }
        ctx.putImageData(img, 0, 0);
        return canvas;
    }
});


/* ======================== THEMATIC RASTERS ================= */

const ASPECT = [
    { label: "Flat (-1)", color: "#b2b2b2" },
    { label: "North (337.5–22.5°)", color: "#ff0000" },
    { label: "Northeast (22.5–67.5°)", color: "#ffa600" },
    { label: "East (67.5–112.5°)", color: "#ffff00" },
    { label: "Southeast (112.5–157.5°)", color: "#00ff00" },
    { label: "South (157.5–202.5°)", color: "#00ffff" },
    { label: "Southwest (202.5–247.5°)", color: "#00a6ff" },
    { label: "West (247.5–292.5°)", color: "#0000ff" },
    { label: "Northwest (292.5–337.5°)", color: "#ff00ff" }
];
const aspectClass = v => v < 0 ? 0 : 1 + (Math.floor((v + 22.5) / 45) % 8);

function computeStats(r, valid) {
    let n = 0, min = Infinity, max = -Infinity, sum = 0, sq = 0, area = 0;
    for (let i = 0; i < r.data.length; i++) {
        const v = r.data[i];
        if (!valid(v)) continue;
        n++; sum += v; sq += v * v;
        if (v < min) min = v;
        if (v > max) max = v;
        area += pixelAreaM2(r, Math.floor(i / r.width));
    }
    if (!n) throw new Error("No valid pixels in " + r.file);
    const every = Math.max(1, Math.floor(n / 200000)), sample = [];
    let seen = 0;
    for (let i = 0; i < r.data.length; i++) if (valid(r.data[i]) && seen++ % every === 0) sample.push(r.data[i]);
    sample.sort((a, b) => a - b);
    const q = p => sample[Math.min(sample.length - 1, Math.floor(p * sample.length))];
    const mean = sum / n;
    return { n, min, max, mean, sd: Math.sqrt(Math.max(0, sq / n - mean * mean)), area, sample, p2: q(0.02), p50: q(0.5), p98: q(0.98) };
}

/* Builds the colour function, the legend and the histogram for one raster */
async function buildSymbology(r, layer, valid, stats) {
    const row = (color, label) => `<div class="legendrow"><i style="background:${color}"></i><span>${esc(label)}</span></div>`;

    if (layer.id === "aspect") {
        const rgb = ASPECT.map(a => hexToRgb(a.color));
        const counts = new Array(9).fill(0);
        for (const v of r.data) if (valid(v)) counts[aspectClass(v)]++;
        return {
            color: v => valid(v) ? rgb[aspectClass(v)] : null,
            legend: ASPECT.map(a => row(a.color, a.label)).join(""),
            hist: { labels: ["Flat", "N", "NE", "E", "SE", "S", "SW", "W", "NW"], values: counts.map(c => 100 * c / stats.n), colors: ASPECT.map(a => a.color) },
            source: "ArcGIS standard aspect colours"
        };
    }

    /* classes from config.js, a .clr file, or the TIFF colour table */
    let table = null, source = "";
    if (layer.clr) {
        const text = await fetchFile(CONFIG.folders.rasters + layer.clr, "text");
        table = new Map(text.trim().split(/\r?\n/).map(l => l.trim().split(/\s+/).map(Number))
            .filter(a => a.length >= 4 && a.every(Number.isFinite)).map(a => [a[0], a.slice(1, 4)]));
        source = "Colours from " + layer.clr;
    } else if (r.colorMap && !layer.classes) {
        const size = r.colorMap.length / 3;
        table = new Map();
        for (const v of new Set(stats.sample)) table.set(v, [0, 1, 2].map(k => r.colorMap[v + k * size] >> 8));
        source = "Colour table stored in the TIFF";
    }

    let color, legend, bins;
    if (table) {
        color = v => valid(v) ? table.get(v) || null : null;
        legend = [...table].slice(0, 40).map(([v, c]) => row(`rgb(${c})`, String(v))).join("");
    } else if (layer.classes) {
        const cls = layer.classes.map(c => ({ ...c, rgb: hexToRgb(c.color) }));
        color = v => valid(v) ? (cls.find(c => v <= c.max) || cls[cls.length - 1]).rgb : null;
        legend = cls.map((c, i) => row(c.color, c.label || `${i ? fmt(cls[i - 1].max, 3) : fmt(stats.min, 3)} – ${fmt(Math.min(c.max, stats.max), 3)}`)).join("");
        source = "Classes defined in config.js";
    } else {
        const log = layer.stretch === "log";
        const lo = layer.stretch === "percent" ? stats.p2 : stats.min;
        const hi = layer.stretch === "percent" ? stats.p98 : stats.max;
        const f = log ? v => Math.log1p(Math.max(0, v)) : v => v;
        const inv = log ? Math.expm1 : v => v;
        const a = f(lo), span = (f(hi) - a) || 1;
        const lut = Array.from({ length: 256 }, (_, i) => rampRGB(layer.ramp, i / 255));
        color = v => valid(v) ? lut[Math.round(255 * Math.max(0, Math.min(1, (f(v) - a) / span)))] : null;
        const ticks = [0, 0.25, 0.5, 0.75, 1].map(t => fmt(inv(a + span * t), 1));
        const stops = layer.ramp.map((c, i) => `${c} ${100 * i / (layer.ramp.length - 1)}%`).join(",");
        legend = `<div class="gradient" style="background:linear-gradient(90deg,${stops})"></div>
                  <div class="ticks">${ticks.map(t => `<span>${t}</span>`).join("")}</div>`;
        source = `Dashboard colour ramp (${log ? "log" : layer.stretch === "percent" ? "2–98 % clip" : "min–max"} stretch), not an imported ArcGIS renderer`;
    }

    /* histogram: 12 bins of equal width (equal log width for log layers) */
    const log = layer.stretch === "log";
    const f = log ? v => Math.log1p(Math.max(0, v)) : v => v, inv = log ? Math.expm1 : v => v;
    const a = f(stats.min), width = ((f(stats.max) - a) || 1) / 12;
    bins = new Array(12).fill(0);
    for (const v of stats.sample) bins[Math.min(11, Math.floor((f(v) - a) / width))]++;
    const hist = {
        labels: bins.map((_, i) => `${fmt(inv(a + i * width), 1)}–${fmt(inv(a + (i + 1) * width), 1)}`),
        values: bins.map(c => 100 * c / stats.sample.length),
        colors: bins.map((_, i) => { const c = color(Math.max(stats.min, Math.min(stats.max, inv(a + (i + 0.5) * width)))); return c ? `rgb(${c})` : "#188b83"; })
    };
    return { color, legend, hist, source };
}

function getRaster(layer) {
    if (!rasterPromises[layer.id]) {
        rasterPromises[layer.id] = (async () => {
            const r = await readRaster(layer.file);
            const valid = makeValidator(r, layer);
            const stats = computeStats(r, valid);
            return { ...r, valid, stats, sym: await buildSymbology(r, layer, valid, stats) };
        })();
        rasterPromises[layer.id].catch(() => delete rasterPromises[layer.id]);
    }
    return rasterPromises[layer.id];
}

/* Only ONE thematic raster is ever on the basin map */
async function selectRaster(id) {
    const request = ++state.rasterRequest;
    state.activeRaster = id;
    Object.values(rasterLayers).forEach(l => mapBasin.removeLayer(l));
    document.querySelectorAll("[data-raster]").forEach(box => {
        box.checked = box.dataset.raster === id;
        box.closest(".layerrow").classList.toggle("selected", box.checked);
    });
    resetBuffer();
    $("basinReadout").textContent = "Click the map to read a pixel value.";

    if (!id) {
        $("activeBadge").textContent = "No raster selected";
        $("layerInfo").textContent = "Choose a layer to view its legend and statistics.";
        drawHistogram(null);
        return;
    }

    const layer = layerById(id);
    $("activeBadge").textContent = "Loading " + layer.name + "…";
    $("layerInfo").textContent = "Reading " + layer.file + "…";
    drawHistogram(null);

    try {
        const r = await getRaster(layer);
        if (request !== state.rasterRequest) return;       // user picked something else meanwhile
        if (!rasterLayers[id]) rasterLayers[id] = new PixelLayer(r, r.sym.color, { pane: "raster", bounds: r.bounds, maxZoom: 20 });
        rasterLayers[id].setOpacity(state.opacity).addTo(mapBasin);
        $("activeBadge").textContent = "Showing: " + layer.name;
        showRasterInfo(layer, r);
        drawHistogram(layer, r);
    } catch (error) {
        console.error(error);
        delete rasterLayers[id];
        if (request !== state.rasterRequest) return;
        $("activeBadge").textContent = "Could not load " + layer.name;
        $("layerInfo").innerHTML = `<p class="alert"><b>Load error:</b> ${esc(error.message)}</p>`;
        showToast(error.message);
    }
}

function showRasterInfo(layer, r) {
    const s = r.stats;
    const stat = (k, v) => `<div>${k}<b>${v}</b></div>`;
    const numbers = layer.id === "aspect" ? "" :
        stat("Minimum", fmt(s.min)) + stat("Maximum", fmt(s.max)) + stat("Mean", fmt(s.mean)) + stat("Median", fmt(s.p50)) + stat("Std. dev.", fmt(s.sd));
    $("layerInfo").innerHTML = `
        <b>${esc(layer.name)}</b>
        <p>${esc(layer.description)}</p>
        <p class="source">Units: ${esc(layer.units || "—")}</p>
        ${r.sym.legend}
        <p class="source">${esc(r.sym.source)}</p>
        <div class="statgrid">${numbers}${stat("Valid area (km²)", fmt(s.area / 1e6))}${stat("Cell size", r.geographic ? fmt(r.dx, 5) + "°" : fmt(r.dx, 1) + " m")}</div>
        <p class="source">${esc(layer.file)} · EPSG:${r.epsg} · ${r.width}×${r.height}</p>
        ${r.notes.map(n => `<p class="alert">⚠ ${esc(n)}</p>`).join("")}`;
}


/* ======================== CHART HELPER ===================== */

function drawChart(id, config) {
    if (typeof Chart === "undefined") return;
    if (charts[id]) charts[id].destroy();
    chartConfigs[id] = config;
    const options = Object.assign({ responsive: true, maintainAspectRatio: false, animation: false }, config.options);
    charts[id] = new Chart($(id), { type: config.type, data: config.data, options });
}

function removeChart(id) {
    if (charts[id]) charts[id].destroy();
    delete charts[id];
    delete chartConfigs[id];
}

const axis = title => ({ title: { display: !!title, text: title }, beginAtZero: true });

function barChart(id, labels, values, colors, xTitle, yTitle, horizontal = false) {
    drawChart(id, {
        type: "bar",
        data: { labels, datasets: [{ data: values, backgroundColor: colors, borderColor: "#6b788088", borderWidth: 1 }] },
        options: { indexAxis: horizontal ? "y" : "x", plugins: { legend: { display: false } }, scales: { x: axis(xTitle), y: axis(yTitle) } }
    });
}

function drawHistogram(layer, r) {
    if (!layer) {
        removeChart("histChart");
        $("histTitle").textContent = "Active raster distribution";
        $("histNote").textContent = "Select a raster to plot its pixel values.";
        return;
    }
    const h = r.sym.hist;
    $("histTitle").textContent = layer.name + " — distribution";
    $("histNote").textContent = `Percent of valid pixels${layer.stretch === "log" ? " (log-width bins)" : ""}. Units: ${layer.units}`;
    barChart("histChart", h.labels, h.values, h.colors, "", "% of pixels");
}


/* ======================== VECTORS ========================== */

function getVector(id) {
    if (!vectorPromises[id]) {
        vectorPromises[id] = (async () => {
            const buffer = await fetchFile(CONFIG.folders.vectors + layerById(id).file);
            let geo = await shp(buffer);
            if (Array.isArray(geo)) geo = { type: "FeatureCollection", features: geo.flatMap(g => g.features) };
            const first = geo.features.find(f => f.geometry);
            if (!first) throw new Error("No features in " + layerById(id).file);
            const sample = first.geometry.coordinates.flat(Infinity);
            if (Math.abs(sample[0]) > 180 || Math.abs(sample[1]) > 90)
                throw new Error(`${layerById(id).file}: coordinates are not latitude/longitude. Add the .prj file to the ZIP.`);
            return geo;
        })();
        vectorPromises[id].catch(() => delete vectorPromises[id]);
    }
    return vectorPromises[id];
}

function orderField(geo) {
    const props = geo.features[0]?.properties || {};
    const wanted = layerById("stream").orderField;
    if (wanted && wanted in props) return wanted;
    return Object.keys(props).find(k => /^(strm_?order|stream_?ord(er)?|str_?order|order_?|strahler|grid_?code)$/i.test(k)) || null;
}

function vectorStyle(id, feature, geo) {
    if (id === "basin") return { color: "#102d45", weight: 3, fill: false };
    if (id === "river") return { color: "#00a6fb", weight: 3.5 };
    if (id === "stream") {
        const field = orderField(geo), order = Number(feature.properties?.[field]) || 1;
        const shades = ["#74add1", "#4a90c2", "#2c73ad", "#185591", "#0b3a73", "#062456"];
        return { color: shades[Math.min(order, 6) - 1] || shades[0], weight: 0.6 + order * 0.55 };
    }
    const layer = layerById("grid"), value = Number(feature.properties?.[layer.field]);
    const cls = layer.classes.find(c => value <= c.max);
    return { color: "#666", weight: 0.4, fillColor: Number.isFinite(value) && cls ? cls.color : "#999", fillOpacity: 0.72 };
}

async function showVector(id, map, key) {
    const geo = await getVector(id), name = key + ":" + id;
    if (!vectorLayers[name]) {
        /* the basin outline must not block clicks meant for rasters */
        const interactive = id !== "basin" && key === "basin";
        vectorLayers[name] = L.geoJSON(geo, {
            pane: id, interactive,
            style: f => vectorStyle(id, f, geo),
            onEachFeature: (f, l) => {
                if (!interactive || !f.properties) return;
                l.bindPopup(Object.entries(f.properties).slice(0, 15).map(([k, v]) => `<b>${esc(k)}</b>: ${esc(v)}`).join("<br>"));
            }
        });
    }
    vectorLayers[name].addTo(map);
    return vectorLayers[name];
}

function vectorLegend(layer, geo) {
    const row = (c, t) => `<div class="legendrow"><i style="background:${c}"></i><span>${t}</span></div>`;
    if (layer.id === "grid") {
        const c = layer.classes;
        return c.map((k, i) => row(k.color, i === 0 ? `≤ ${k.max}` : k.max === Infinity ? `> ${c[i - 1].max}` : `${c[i - 1].max} – ${k.max}`)).join("") +
            `<p class="source">Field: ${layer.field}</p>`;
    }
    if (layer.id === "stream" && geo) {
        const field = orderField(geo);
        if (!field) return row(layer.swatch, "Stream (no order field detected)");
        const orders = [...new Set(geo.features.map(f => Number(f.properties?.[field])))].filter(Number.isFinite).sort((a, b) => a - b);
        return orders.map(o => row(vectorStyle("stream", { properties: { [field]: o } }, geo).color, "Order " + o)).join("") + `<p class="source">Field: ${esc(field)}</p>`;
    }
    return row(layer.swatch, layer.name);
}

async function showVectorInfo(layer) {
    const geo = await getVector(layer.id);
    $("layerInfo").innerHTML = `<b>${esc(layer.name)}</b><p>${esc(layer.description)}</p>${vectorLegend(layer, geo)}
        <p class="source">${esc(layer.file)} · ${geo.features.length} features</p>`;
}


/* ======================== GEOMETRY METRICS ================= */

const linesOf = geo => geo.features.flatMap(f => {
    const g = f.geometry;
    if (!g) return [];
    if (g.type === "LineString") return [g.coordinates];
    if (g.type === "MultiLineString" || g.type === "Polygon") return g.coordinates;
    if (g.type === "MultiPolygon") return g.coordinates.flat();
    return [];
});

const pathLength = pts => pts.reduce((s, p, i) => i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0, 0);

function polygonAreaM2(geo) {
    const ring = r => { const p = r.map(toMetres); let s = 0; for (let i = 0; i < p.length - 1; i++) s += p[i][0] * p[i + 1][1] - p[i + 1][0] * p[i][1]; return Math.abs(s / 2); };
    return geo.features.reduce((total, f) => {
        const g = f.geometry;
        const polys = g?.type === "Polygon" ? [g.coordinates] : g?.type === "MultiPolygon" ? g.coordinates : [];
        return total + polys.reduce((s, rings) => s + ring(rings[0]) - rings.slice(1).reduce((a, h) => a + ring(h), 0), 0);
    }, 0);
}

async function computeBasinMetrics() {
    const geo = await getVector("basin");
    const area = polygonAreaM2(geo);
    if (!area) throw new Error("Basin ZIP contains no polygon.");
    $("basinArea").textContent = fmt(area / 1e6) + " km²";
    $("basinPerimeter").textContent = fmt(linesOf(geo).reduce((s, l) => s + pathLength(l.map(toMetres)), 0) / 1000) + " km";
    const pts = linesOf(geo).flat().map(toMetres);
    const span = k => (pts.reduce((m, p) => Math.max(m, p[k]), -Infinity) - pts.reduce((m, p) => Math.min(m, p[k]), Infinity)) / 1000;
    const b = L.geoJSON(geo).getBounds();
    $("basinExtent").textContent = `E–W ${fmt(span(0), 1)} km × N–S ${fmt(span(1), 1)} km · ${b.getSouth().toFixed(3)}–${b.getNorth().toFixed(3)}°N, ${b.getWest().toFixed(3)}–${b.getEast().toFixed(3)}°E`;
}

async function computeRiverMetrics() {
    const geo = await getVector("river");
    if (geo.features.some(f => /Polygon/.test(f.geometry?.type))) {
        $("riverLength").textContent = "—";
        $("riverStretch").textContent = "River file is a polygon; a line centreline is needed for length.";
        return;
    }
    const lines = linesOf(geo).map(l => l.map(toMetres));
    const total = lines.reduce((s, l) => s + pathLength(l), 0);
    const ends = lines.flatMap(l => [l[0], l[l.length - 1]]);
    let span = 0;
    ends.forEach(a => ends.forEach(b => { span = Math.max(span, Math.hypot(a[0] - b[0], a[1] - b[1])); }));
    /* sinuosity only makes sense for one unbranched line: exactly two loose ends */
    const degree = new Map();
    ends.forEach(p => { const k = Math.round(p[0]) + "," + Math.round(p[1]); degree.set(k, (degree.get(k) || 0) + 1); });
    const values = [...degree.values()];
    const single = values.filter(v => v === 1).length === 2 && values.every(v => v <= 2);
    $("riverLength").textContent = fmt(total / 1000) + " km";
    $("riverStretch").textContent = `Straight-line stretch ${fmt(span / 1000, 1)} km` +
        (single ? ` · sinuosity ${fmt(total / span, 2)}` : " · multiple branches/gaps: check the centreline");
}

async function computeStreamStats() {
    const geo = await getVector("stream"), field = orderField(geo);
    const byOrder = new Map();
    let total = 0;
    geo.features.forEach(f => {
        const len = linesOf({ features: [f] }).reduce((s, l) => s + pathLength(l.map(toMetres)), 0) / 1000;
        total += len;
        const key = field ? Number(f.properties?.[field]) : 0;
        byOrder.set(key, (byOrder.get(key) || 0) + len);
    });
    const basinKm2 = polygonAreaM2(await getVector("basin")) / 1e6;
    $("basinDD").textContent = fmt(total / basinKm2, 3);
    $("basinDDnote").textContent = `km/km² · ${fmt(total, 1)} km of mapped streams ÷ basin area`;
    if (!field) {
        const names = Object.keys(geo.features[0]?.properties || {}).join(", ");
        $("streamNote").textContent = `No stream-order field detected. Set orderField in config.js. Fields: ${names}`;
        return;
    }
    const keys = [...byOrder.keys()].sort((a, b) => a - b);
    $("streamNote").textContent = `Total ${fmt(total, 1)} km · order field “${field}”`;
    barChart("streamChart", keys.map(k => "Order " + k), keys.map(k => byOrder.get(k)),
        keys.map(k => vectorStyle("stream", { properties: { [field]: k } }, geo).color), "", "Length (km)");
}

async function computeGridStats() {
    const geo = await getVector("grid"), layer = layerById("grid");
    const values = geo.features.map(f => Number(f.properties?.[layer.field])).filter(Number.isFinite);
    if (!values.length) { $("gridNote").textContent = `Field “${layer.field}” was not found in the grid.`; return; }
    const counts = layer.classes.map(() => 0);
    values.forEach(v => counts[layer.classes.findIndex(c => v <= c.max)]++);
    $("gridNote").textContent = `${values.length} grid cells by ${layer.field}`;
    const c = layer.classes;
    barChart("gridChart", c.map((k, i) => i === 0 ? `≤ ${fmt(k.max)}` : k.max === Infinity ? `> ${fmt(c[i - 1].max)}` : `${fmt(c[i - 1].max)}–${fmt(k.max)}`),
        counts, c.map(k => k.color), "Drainage density class", "Number of cells");
}


/* ======================== LAYER CONTROLS =================== */

function createLayerControls() {
    CONFIG.layers.forEach(layer => {
        const isRaster = layer.type === "raster";
        const row = document.createElement("div");
        row.className = "layerrow";
        row.innerHTML = `<label><input type="checkbox" data-${isRaster ? "raster" : "layer"}="${layer.id}">
            <span class="layername">${esc(layer.name)}<small>${esc(layer.file)}</small></span></label>
            <button type="button" class="zoombtn" title="Zoom to layer">⤢</button>`;
        const box = row.querySelector("input");

        box.addEventListener("change", () => safe(layer.name, async () => {
            if (isRaster) return selectRaster(box.checked ? layer.id : null);
            if (!box.checked) {
                const l = vectorLayers["basin:" + layer.id];
                if (l) mapBasin.removeLayer(l);
                return;
            }
            try {
                await showVector(layer.id, mapBasin, "basin");
                if (!box.checked) mapBasin.removeLayer(vectorLayers["basin:" + layer.id]);
                else if (!state.activeRaster) await showVectorInfo(layer);
                else showToast(layer.name + " added over the raster.");
            } catch (error) { box.checked = false; throw error; }
        }));

        row.querySelector(".zoombtn").addEventListener("click", () => safe(layer.name, async () => {
            if (!box.checked) { box.checked = true; box.dispatchEvent(new Event("change")); }
            if (isRaster) mapBasin.fitBounds((await getRaster(layer)).bounds);
            else mapBasin.fitBounds(L.geoJSON(await getVector(layer.id)).getBounds());
        }));

        /* clicking a vector's name also shows its legend */
        if (!isRaster) row.querySelector(".layername").addEventListener("click", () => safe(layer.name, () => showVectorInfo(layer)));

        $(isRaster ? "rasterList" : "vectorList").appendChild(row);
    });

    $("opacity").addEventListener("input", e => {
        state.opacity = Number(e.target.value);
        Object.values(rasterLayers).forEach(l => l.setOpacity(state.opacity));
    });
}


/* ======================== BASIN CLICK & BUFFER ============= */

function readRadius(id, fallback) {
    const input = $(id);
    const km = Math.max(Number(input.min), Math.min(Number(input.max), Number(input.value) || fallback));
    input.value = km;
    return km;
}

function resetBuffer() {
    if (state.basinBuffer) { mapBasin.removeLayer(state.basinBuffer); state.basinBuffer = null; }
    if (state.basinMarker) { mapBasin.removeLayer(state.basinMarker); state.basinMarker = null; }
    $("bufferInfo").textContent = "No buffer drawn.";
}

function setArmed(on) {
    state.bufferArmed = on;
    $("mapBasin").parentElement.classList.toggle("picking", on);
    /* let the click pass through vector features while placing a buffer */
    ["grid", "stream", "river"].forEach(p => mapBasin.getPane(p).classList.toggle("nopick", on));
}

async function onBasinClick(event) {
    const id = state.activeRaster;
    if (state.bufferArmed) {
        setArmed(false);
        const km = readRadius("bufferKm", 1);
        resetBuffer();
        state.basinBuffer = L.circle(event.latlng, { pane: "marks", interactive: false, radius: km * 1000, color: "#d6336c", weight: 2, dashArray: "6 5", fillOpacity: 0.07 }).addTo(mapBasin);
        mapBasin.fitBounds(state.basinBuffer.getBounds(), { padding: [30, 30] });
        let html = `<b>Radius ${km} km</b> · circle area ${fmt(Math.PI * km * km)} km²<br>`;
        if (!id) html += "Select a raster to summarise its values inside the circle.";
        else {
            const layer = layerById(id), r = await getRaster(layer);
            let n = 0, sum = 0, min = Infinity, max = -Infinity, area = 0;
            const dirs = new Array(9).fill(0);
            forCellsInCircle(r, event.latlng, km * 1000, (i, row) => {
                const v = r.data[i];
                if (!r.valid(v)) return;
                n++; sum += v; min = Math.min(min, v); max = Math.max(max, v); area += pixelAreaM2(r, row);
                if (id === "aspect") dirs[aspectClass(v)]++;
            });
            html += `<b>${esc(layer.name)}</b><br>`;
            if (!n) html += "No valid raster cells inside this circle.";
            else if (id === "aspect") {
                const top = dirs.indexOf(Math.max(...dirs));
                html += `Most common: ${ASPECT[top].label} (${fmt(100 * dirs[top] / n, 1)} % of cells)<br>`;
            } else {
                html += `Mean ${fmt(sum / n)} · min ${fmt(min)} · max ${fmt(max)}<br>Whole-raster mean ${fmt(r.stats.mean)}<br>`;
            }
            if (n) html += `Data area inside ${fmt(area / 1e6)} km² (${n.toLocaleString()} cells)`;
        }
        $("bufferInfo").innerHTML = html + `<br><span class="source">A geometric summary. It does not model transport or a turbidity plume. For turbidity, use Buffer analysis in Module 02.</span>`;
        return;
    }

    if (!id) return;
    const r = await getRaster(layerById(id));
    if (id !== state.activeRaster) return;
    const c = cellAt(r, event.latlng);
    const inside = c.col >= 0 && c.row >= 0 && c.col < r.width && c.row < r.height;
    const v = inside ? r.data[c.row * r.width + c.col] : NaN;
    let text = "No data here";
    if (inside && r.valid(v)) text = id === "aspect" ? `${fmt(v, 1)}° — ${ASPECT[aspectClass(v)].label}` : `${fmt(v, 3)} ${layerById(id).units}`;
    $("basinReadout").innerHTML = `<b>${esc(layerById(id).name)}:</b> ${esc(text)} · ${event.latlng.lat.toFixed(5)}, ${event.latlng.lng.toFixed(5)}`;
    if (state.basinMarker) mapBasin.removeLayer(state.basinMarker);
    state.basinMarker = L.circleMarker(event.latlng, { pane: "marks", interactive: false, radius: 5, color: "#fff", fillColor: "#d6336c", fillOpacity: 1 }).addTo(mapBasin);
}


/* ======================== NDTI ============================= */

const ndtiClass = v => CONFIG.ndti.classes.find(c => c.value === v);

async function loadNDTI() {
    const r = await readRaster(CONFIG.ndti.file);
    const noData = v => !Number.isFinite(v) || v === r.noData || Math.abs(v) > 1e30;

    /* unique values actually stored in the raster */
    const counts = new Map();
    for (const v of r.data) {
        if (noData(v)) continue;
        counts.set(v, (counts.get(v) || 0) + 1);
        if (counts.size > 64) throw new Error("This raster has more than 64 unique values, so it is not the classified NDTI raster.");
    }
    const present = [...counts.keys()].sort((a, b) => a - b);

    /* codes 0–4 as configured; if the file stores 1–5, shift them */
    const oneBased = present.includes(5) && !present.includes(0);
    const classOf = new Int8Array(r.data.length).fill(-1);
    const stats = CONFIG.ndti.classes.map(() => ({ count: 0, area: 0, bounds: L.latLngBounds([]), box: [Infinity, Infinity, -1, -1] }));
    for (let i = 0; i < r.data.length; i++) {
        const v = r.data[i];
        if (noData(v)) continue;
        const k = oneBased ? v - 1 : v;
        if (!ndtiClass(k)) continue;
        classOf[i] = k;
        const row = Math.floor(i / r.width), col = i - row * r.width, s = stats[k], b = s.box;
        s.count++; s.area += pixelAreaM2(r, row);
        b[0] = Math.min(b[0], col); b[1] = Math.min(b[1], row); b[2] = Math.max(b[2], col); b[3] = Math.max(b[3], row);
    }
    const bounds = L.latLngBounds([]);
    stats.forEach(s => {
        if (!s.count) return;
        const [a, b, c, d] = s.box;
        [[a, b], [c, b], [a, d], [c, d]].forEach(p => s.bounds.extend(cellLatLng(r, p[0], p[1])));
        bounds.extend(s.bounds);
    });
    if (!bounds.isValid()) throw new Error(`No class values found. Values in file: ${present.slice(0, 10).join(", ")}`);

    state.ndti = { ...r, classOf, stats, valid: bounds, present };
    state.ndti.patches = findPatches(CONFIG.ndti.highValues);

    const rgb = CONFIG.ndti.classes.map(c => hexToRgb(c.color));
    state.ndtiLayer = new PixelLayer({ ...r, data: classOf },
        v => (v < 0 || state.ndtiHidden.has(v)) ? null : rgb[v],
        { pane: "raster", bounds: r.bounds, maxZoom: 20, keepThin: true }).addTo(mapWater);

    renderNDTILegend(oneBased);
    renderPatches();
    barChart("ndtiBar", CONFIG.ndti.classes.map(c => c.label.replace(" Relative NDTI", "")),
        stats.map(s => s.area / 1e4), CONFIG.ndti.classes.map(c => c.color), "", "Area (ha)");
    $("ndtiIdentify").textContent = "Click an NDTI pixel to identify its class.";
    if ($("water").classList.contains("active")) fitWater();
}

function renderNDTILegend(oneBased) {
    const n = state.ndti, total = n.stats.reduce((s, c) => s + c.count, 0);
    $("ndtiLegend").innerHTML = CONFIG.ndti.classes.map(c => {
        const s = n.stats[c.value];
        return `<div class="legendrow"><label><input type="checkbox" checked data-ndti="${c.value}"><i style="background:${c.color}"></i>
            <span><b>${c.value} · ${c.label}</b><small>${c.range} · ${s.count.toLocaleString()} px · ${fmt(s.area / 1e4)} ha · ${fmt(100 * s.count / total, 1)} %</small></span></label>
            <button type="button" class="zoombtn" data-zoom="${c.value}" title="Zoom to this class">⤢</button></div>`;
    }).join("");
    const differences = CONFIG.ndti.classes.filter(c => n.stats[c.value].count !== c.expected);
    $("ndtiCheck").innerHTML = `Unique values in file: ${n.present.join(", ")}${oneBased ? " (read as classes 0–4 in order)" : ""}. ` +
        (differences.length ? `<span class="alert">⚠ Pixel counts differ from your recorded counts for class ${differences.map(c => c.value).join(", ")}. Check the file and its NoData value.</span>`
            : "✓ Pixel counts match your recorded counts.") + `<br>${esc(CONFIG.ndti.file)} · EPSG:${n.epsg}`;

    $("ndtiLegend").querySelectorAll("[data-ndti]").forEach(box => box.addEventListener("change", () => {
        const v = Number(box.dataset.ndti);
        box.checked ? state.ndtiHidden.delete(v) : state.ndtiHidden.add(v);
        state.ndtiLayer.redraw();
    }));
    $("ndtiLegend").querySelectorAll("[data-zoom]").forEach(button => button.addEventListener("click", () => {
        const s = n.stats[Number(button.dataset.zoom)];
        if (s.count) mapWater.fitBounds(s.bounds, { maxZoom: 17 });
    }));
}

/* flood fill (8 neighbours) over cells whose class is in "values" */
function floodFill(start, values, seen) {
    const n = state.ndti, cells = [start];
    seen[start] = 1;
    for (let q = 0; q < cells.length; q++) {
        const row = Math.floor(cells[q] / n.width), col = cells[q] % n.width;
        for (let y = Math.max(0, row - 1); y <= Math.min(n.height - 1, row + 1); y++)
            for (let x = Math.max(0, col - 1); x <= Math.min(n.width - 1, col + 1); x++) {
                const j = y * n.width + x;
                if (!seen[j] && values.includes(n.classOf[j])) { seen[j] = 1; cells.push(j); }
            }
    }
    return cells;
}

function describePatch(cells) {
    const n = state.ndti;
    const xy = i => [i % n.width, Math.floor(i / n.width)];
    let area = 0;
    const bounds = L.latLngBounds([]);
    cells.forEach(i => { const [c, r] = xy(i); area += pixelAreaM2(n, r); bounds.extend(cellLatLng(n, c, r)); });
    /* two-sweep estimate of the longest straight-line distance across the patch */
    const farthest = from => {
        let best = from, d = 0;
        cells.forEach(i => { const m = mapWater.distance(cellLatLng(n, ...xy(from)), cellLatLng(n, ...xy(i))); if (m > d) { d = m; best = i; } });
        return [best, d];
    };
    const span = cells.length > 1 ? farthest(farthest(cells[0])[0])[1] : 0;
    return { cells, area, span, bounds, centre: bounds.getCenter() };
}

function findPatches(values) {
    const n = state.ndti, seen = new Uint8Array(n.classOf.length), found = [];
    for (let i = 0; i < n.classOf.length; i++)
        if (!seen[i] && values.includes(n.classOf[i])) found.push(floodFill(i, values, seen));
    return found.sort((a, b) => b.length - a.length).slice(0, 8);
}

function renderPatches() {
    const patches = state.ndti.patches.map(describePatch);
    $("patchTable").innerHTML = patches.map((p, i) => `<tr><td>${i + 1}</td><td>${p.cells.length}</td><td>${fmt(p.area / 1e4)}</td><td>${fmt(p.span, 0)}</td>
        <td>${p.centre.lat.toFixed(5)}</td><td>${p.centre.lng.toFixed(5)}</td><td><button type="button" class="chip" data-patch="${i}">Zoom</button></td></tr>`).join("")
        || `<tr><td colspan="7">No High or Very High pixels found.</td></tr>`;
    $("patchTable").querySelectorAll("[data-patch]").forEach(b => b.addEventListener("click", () => {
        const p = patches[Number(b.dataset.patch)];
        clearWaterSelection();
        highlightCells(p.cells);
        mapWater.fitBounds(p.bounds, { maxZoom: 18, padding: [40, 40] });
        $("mapWater").scrollIntoView({ behavior: "smooth", block: "center" });
    }));
}

function addWaterShape(shape) { state.waterShapes.push(shape.addTo(mapWater)); return shape; }

function clearWaterSelection() {
    state.waterShapes.forEach(s => mapWater.removeLayer(s));
    state.waterShapes = [];
}

/* outline highlighted cells (only the patch edge, so class colours stay visible) */
function highlightCells(cells) {
    const n = state.ndti, set = new Set(cells), edges = [];
    const corner = (c, r) => { const p = n.toLL.forward([n.x0 + c * n.dx, n.y0 - r * n.dy]); return [p[1], p[0]]; };
    cells.forEach(i => {
        const c = i % n.width, r = Math.floor(i / n.width);
        if (r === 0 || !set.has(i - n.width)) edges.push([corner(c, r), corner(c + 1, r)]);
        if (!set.has(i + n.width)) edges.push([corner(c, r + 1), corner(c + 1, r + 1)]);
        if (c === 0 || !set.has(i - 1)) edges.push([corner(c, r), corner(c, r + 1)]);
        if (c === n.width - 1 || !set.has(i + 1)) edges.push([corner(c + 1, r), corner(c + 1, r + 1)]);
    });
    addWaterShape(L.polyline(edges, { pane: "marks", interactive: false, color: "#d100d1", weight: 2.5 }));
}

function identifyNDTI(latlng) {
    const n = state.ndti, c = cellAt(n, latlng);
    /* the river is narrow: snap to the nearest water pixel within about 8 screen pixels */
    const tolerance = mapWater.distance(latlng, mapWater.containerPointToLatLng(mapWater.latLngToContainerPoint(latlng).add([8, 0])));
    let best = -1, bestD = Infinity;
    const exact = c.col >= 0 && c.row >= 0 && c.col < n.width && c.row < n.height ? c.row * n.width + c.col : -1;
    if (exact >= 0 && n.classOf[exact] >= 0 && !state.ndtiHidden.has(n.classOf[exact])) best = exact;
    else forCellsInCircle(n, latlng, tolerance, (i, row, col) => {
        if (n.classOf[i] < 0 || state.ndtiHidden.has(n.classOf[i])) return;
        const d = Math.hypot(col - c.col, row - c.row);
        if (d < bestD) { bestD = d; best = i; }
    });
    if (best < 0) { $("ndtiIdentify").textContent = "No visible NDTI water pixel here."; return; }

    const value = n.classOf[best], item = ndtiClass(value), high = CONFIG.ndti.highValues.includes(value);
    const group = high ? CONFIG.ndti.highValues : [value];
    const patch = describePatch(floodFill(best, group, new Uint8Array(n.classOf.length)));
    const col = best % n.width, row = Math.floor(best / n.width), where = cellLatLng(n, col, row);
    clearWaterSelection();
    highlightCells(patch.cells);
    addWaterShape(L.circleMarker(where, { pane: "marks", interactive: false, radius: 5, color: "#fff", weight: 2, fillColor: item.color, fillOpacity: 1 }));

    $("ndtiIdentify").innerHTML = `<b style="color:inherit">Class ${value}: ${item.label}</b><br>
        NDTI range: ${item.range}<br>Location: ${where[0].toFixed(5)}, ${where[1].toFixed(5)}<br><br>
        <b>Connected ${high ? "High + Very High" : "same-class"} patch</b><br>
        ${patch.cells.length} pixels · ${fmt(patch.area / 1e4)} ha<br>Longest straight-line span ≈ ${fmt(patch.span, 0)} m<br>
        <span class="source">Extent mapped in this one image (outlined in magenta).</span>`;

    if ($("autoZoom").checked) {
        if (patch.cells.length > 1) mapWater.fitBounds(patch.bounds.pad(0.6), { maxZoom: 17 });
        else mapWater.setView(where, Math.max(mapWater.getZoom(), 17));
    }
}

function analyseWaterBuffer(latlng) {
    const n = state.ndti, km = readRadius("waterKm", 0.5);
    const counts = CONFIG.ndti.classes.map(() => 0), areas = CONFIG.ndti.classes.map(() => 0);
    forCellsInCircle(n, latlng, km * 1000, (i, row) => {
        const k = n.classOf[i];
        if (k >= 0) { counts[k]++; areas[k] += pixelAreaM2(n, row) / 1e4; }
    });
    clearWaterSelection();
    const circle = addWaterShape(L.circle(latlng, { pane: "marks", interactive: false, radius: km * 1000, color: "#d100d1", weight: 2, dashArray: "6 5", fillOpacity: 0.05 }));
    if ($("autoZoom").checked) mapWater.fitBounds(circle.getBounds(), { padding: [20, 20] });

    const water = areas.reduce((a, b) => a + b, 0);
    const high = CONFIG.ndti.highValues.reduce((s, v) => s + areas[v], 0);
    const station = mapWater.distance(latlng, [CONFIG.cpcb.station.lat, CONFIG.cpcb.station.lon]) / 1000;
    $("ndtiIdentify").innerHTML = `<b>Buffer ${km} km</b> around ${latlng.lat.toFixed(5)}, ${latlng.lng.toFixed(5)}<br>
        Mapped water pixels: ${counts.reduce((a, b) => a + b, 0).toLocaleString()} (${fmt(water)} ha)<br>
        High + Very High: <b>${fmt(high)} ha</b>${water ? ` = ${fmt(100 * high / water, 1)} % of water in buffer` : ""}<br>
        Distance to CPCB station: ${fmt(station)} km<br>
        <span class="source">Area of high relative NDTI inside the circle. It does not show how far turbidity travels or what it affects.</span>`;
    $("bufChartTitle").textContent = `NDTI classes inside ${km} km buffer`;
    $("bufChartNote").textContent = water ? "Area of each class inside the circle." : "No water pixels inside this circle.";
    barChart("ndtiBufChart", CONFIG.ndti.classes.map(c => c.label.replace(" Relative NDTI", "")), areas, CONFIG.ndti.classes.map(c => c.color), "", "Area (ha)");
}

function fitWater() {
    mapWater.invalidateSize();
    if (state.ndti) { mapWater.fitBounds(state.ndti.valid, { padding: [20, 20] }); state.waterFitted = true; }
}

function setupWaterTools() {
    const setMode = mode => {
        state.waterMode = mode;
        $("modeIdentify").classList.toggle("on", mode === "identify");
        $("modeBuffer").classList.toggle("on", mode === "buffer");
        $("mapWater").parentElement.classList.toggle("picking", mode === "buffer");
    };
    $("modeIdentify").addEventListener("click", () => setMode("identify"));
    $("modeBuffer").addEventListener("click", () => { setMode("buffer"); showToast("Click the water map to analyse a buffer."); });
    $("zoomNdti").addEventListener("click", fitWater);
    $("waterHome").addEventListener("click", fitWater);
    $("waterClear").addEventListener("click", () => {
        clearWaterSelection();
        $("ndtiIdentify").textContent = "Click an NDTI pixel to identify its class.";
        removeChart("ndtiBufChart");
        $("bufChartTitle").textContent = "NDTI classes inside buffer";
        $("bufChartNote").textContent = "Choose “Buffer analysis” and click on or near the river.";
    });
    mapWater.on("click", e => {
        if (!state.ndti) return;
        safe("NDTI", () => state.waterMode === "buffer" ? analyseWaterBuffer(e.latlng) : identifyNDTI(e.latlng));
    });
}


/* ======================== CPCB ============================= */

function parseCSV(text) {
    const rows = [[]];
    let cell = "", quoted = false;
    text = text.replace(/^﻿/, "");
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
            else if (ch === '"') quoted = false;
            else cell += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ",") { rows[rows.length - 1].push(cell); cell = ""; }
        else if (ch === "\n") { rows[rows.length - 1].push(cell.replace(/\r$/, "")); cell = ""; rows.push([]); }
        else cell += ch;
    }
    if (cell) rows[rows.length - 1].push(cell);
    const [head, ...body] = rows;
    return body.filter(r => r.length === head.length).map(r => Object.fromEntries(head.map((h, i) => [h.trim(), r[i]])));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const average = a => a.reduce((s, v) => s + v, 0) / a.length;
const median = a => { const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function summarise(rows) {
    return CONFIG.cpcb.parameters.map(p => {
        const obs = rows.filter(r => r.Parameter === p.key && r.Value_numeric !== "" && Number.isFinite(Number(r.Value_numeric)))
            .map(r => ({ date: r.Date_parsed.slice(0, 10), value: Number(r.Value_numeric) }))
            .sort((a, b) => a.date.localeCompare(b.date));
        if (!obs.length) return null;
        const values = obs.map(o => o.value);
        const hasLimit = p.low !== undefined || p.high !== undefined;
        const ok = v => (p.low === undefined || v >= p.low) && (p.high === undefined || v <= p.high);
        const season = monsoon => { const v = obs.filter(o => { const m = Number(o.date.slice(5, 7)); return (m >= 6 && m <= 9) === monsoon; }).map(o => o.value); return v.length ? { mean: average(v), n: v.length } : null; };
        return { ...p, obs, n: values.length, mean: average(values), median: median(values), min: Math.min(...values), max: Math.max(...values),
            years: [...new Set(obs.map(o => o.date.slice(0, 4)))].join(", "), hasLimit, within: hasLimit ? values.filter(ok).length : null, ok,
            monsoon: season(true), dry: season(false) };
    }).filter(Boolean);
}

async function loadCPCB() {
    const rows = parseCSV(await fetchFile(CONFIG.folders.water + CONFIG.cpcb.file, "text"));
    const data = summarise(rows);
    if (!data.length) throw new Error("CPCB CSV needs Parameter, Value_numeric and Date_parsed columns.");
    const by = Object.fromEntries(data.map(d => [d.key, d]));
    $("cpcbSource").textContent = `LIVE FROM CSV · ${rows.length} RECORDS`;

    $("cpcbCards").innerHTML = ["Turbidity", "pH", "DO", "BOD", "Fecal_coliform", "Electrical_conductivity", "Total_solids"].filter(k => by[k]).map(k => {
        const d = by[k];
        return `<article><small>${d.name.toUpperCase()} · MEAN</small><strong>${fmt(d.mean)}</strong><span>${d.unit} · ${d.years} · n=${d.n} · range ${fmt(d.min)}–${fmt(d.max)}</span></article>`;
    }).join("");

    $("cpcbTable").innerHTML = data.map(d => `<tr><td>${d.name}</td><td>${d.years}</td><td>${d.n}</td><td>${fmt(d.mean, 3)}</td><td>${fmt(d.median)}</td>
        <td>${fmt(d.min)}</td><td>${fmt(d.max)}</td><td>${d.unit}</td><td class="wrap">${d.limit}</td><td>${d.hasLimit ? `${d.within} / ${d.n}` : "—"}</td></tr>`).join("");
    $("limitSources").innerHTML = `Limit sources: <a href="https://cpcb.nic.in/water-quality-criteria/" target="_blank" rel="noopener">CPCB designated-best-use criteria</a> ·
        <a href="https://cpcb.nic.in/NGTMC/T_1_d.pdf" target="_blank" rel="noopener">CPCB bathing-water criteria</a> ·
        <a href="https://consumerhelpline.gov.in/public/assets/docs/bis/IS10500-2012.pdf" target="_blank" rel="noopener">BIS IS 10500:2012</a> (check for later amendments)`;

    renderAnalysis(by);
    renderSeries(data);

    const limited = data.filter(d => d.hasLimit);
    barChart("complianceChart", limited.map(d => d.name), limited.map(d => 100 * d.within / d.n), limited.map(d => d.within === d.n ? "#188b83" : "#d97706"), "% of readings within limit", "", true);
    barChart("countChart", data.map(d => `${d.name} (${d.years})`), data.map(d => d.n), "#6c8ebf", "Observations", "", true);

    const dates = [...new Set(data.flatMap(d => d.obs.map(o => o.date)))].sort();
    $("obsHead").innerHTML = "<tr><th>Date</th>" + data.map(d => `<th>${d.name}<br>${d.unit}</th>`).join("") + "</tr>";
    $("obsBody").innerHTML = dates.map(date => `<tr><td>${date}</td>` + data.map(d => {
        const found = d.obs.filter(o => o.date === date);
        return found.length ? `<td class="${d.hasLimit && !d.ok(found[0].value) ? "over" : ""}">${found.map(o => o.value).join("; ")}</td>` : "<td>—</td>";
    }).join("") + "</tr>").join("");
}

/* text is generated from the CSV, so it stays correct if the data change */
function renderAnalysis(by) {
    const cards = [];
    const dateText = d => `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
    const peak = d => dateText(d.obs.find(o => o.value === d.max).date);
    const seasons = d => d.monsoon && d.dry ? ` Mean Jun–Sep ${fmt(d.monsoon.mean)} (n=${d.monsoon.n}) vs other months ${fmt(d.dry.mean)} (n=${d.dry.n}); too few readings for a seasonal conclusion.` : "";
    const add = (title, text, flag) => cards.push(`<div class="${flag ? "flag" : ""}"><b>${title}</b><br>${text}</div>`);

    let d = by.Turbidity;
    if (d) {
        const over = d.obs.filter(o => o.value > d.high).length;
        add("Turbidity", `${d.n} readings, mean ${fmt(d.mean)} NTU, median ${fmt(d.median)}, range ${d.min}–${d.max}. Peak on ${peak(d)}. ${over} of ${d.n} exceed 5 NTU and ${d.obs.filter(o => o.value > 1).length} of ${d.n} exceed 1 NTU. These are drinking-water limits, used only to say raw river water should not be assumed drinkable on clarity grounds.${seasons(d)}`, over > 0);
    }
    d = by.pH;
    if (d) add("pH", `Range ${d.min}–${d.max}, mean ${fmt(d.mean)}. ${d.within} of ${d.n} readings are within 6.5–8.5.${seasons(d)}`, d.within < d.n);
    d = by.Fecal_coliform;
    if (d) add("Fecal coliform", `Range ${d.min}–${d.max} MPN/100 mL, mean ${fmt(d.mean, 1)}. ${d.within} of ${d.n} are within the desirable bathing value of 500; ${d.obs.filter(o => o.value > 2500).length} exceed 2500. Fecal coliform is still present, so this is not a statement that the water is safe to drink.${seasons(d)}`, d.within < d.n);
    d = by.DO;
    if (d) add("Dissolved oxygen", `Range ${d.min}–${d.max} mg/L, mean ${fmt(d.mean)}. ${d.within} of ${d.n} meet the bathing minimum of 5 mg/L.${seasons(d)}`, d.within < d.n);
    d = by.BOD;
    if (d) {
        const first = d.obs.slice(0, 3).map(o => o.value), last = d.obs.slice(-3).map(o => o.value);
        add("BOD", `Range ${d.min}–${d.max} mg/L, mean ${fmt(d.mean)}. ${d.within} of ${d.n} are within 3 mg/L; ${d.obs.filter(o => o.value > 2).length} exceed the stricter Class A value of 2 mg/L. First three readings average ${fmt(average(first))}, last three ${fmt(average(last))}. One year of data cannot establish a long-term trend.`, d.within < d.n);
    }
    add("What cannot be concluded", "CPCB use classes A–C need total coliform, which is not in this extract, so no class is assigned. There is one station only. The 2020–2021 readings cannot validate the 2025 NDTI classes.", true);
    $("cpcbAnalysis").innerHTML = cards.join("");
}

function renderSeries(data) {
    const series = data.filter(d => d.n > 1);
    $("seriesGrid").innerHTML = series.map(d => `<article class="panel"><h3>${d.name} — ${d.years}</h3>
        <p class="muted">${d.unit} by sampling date${d.hasLimit ? ". Dashed line = reference limit" : ""}${d.key === "Electrical_conductivity" ? " (2250, above the plotted range)" : ""}</p>
        <div class="chartbox"><canvas id="series_${d.key}"></canvas></div></article>`).join("");
    series.forEach(d => {
        const line = (label, value, color) => ({ label, data: d.obs.map(() => value), borderColor: color, borderDash: [6, 5], pointRadius: 0, borderWidth: 1.5 });
        const sets = [{ label: d.name, data: d.obs.map(o => o.value), borderColor: "#188b83", backgroundColor: "#188b83", pointRadius: 4, borderWidth: 2 }];
        if (d.key !== "Electrical_conductivity") {
            if (d.high !== undefined) sets.push(line(d.key === "Fecal_coliform" ? "Desirable max" : "Upper limit", d.high, "#d97706"));
            if (d.low !== undefined) sets.push(line("Lower limit", d.low, "#c0392b"));
        }
        drawChart("series_" + d.key, {
            type: "line",
            data: { labels: d.obs.map(o => `${Number(o.date.slice(8))} ${MONTHS[Number(o.date.slice(5, 7)) - 1]}`), datasets: sets },
            options: { plugins: { legend: { labels: { boxWidth: 18 } } }, scales: { y: { grace: "10%", beginAtZero: d.key !== "pH" } } }
        });
    });
}


/* ======================== STATION & LOCATION =============== */

function addStation(map) {
    const s = CONFIG.cpcb.station;
    L.circleMarker([s.lat, s.lon], { pane: "marks", radius: 7, color: "#fff", weight: 2.5, fillColor: "#7b2cbf", fillOpacity: 1, bubblingMouseEvents: false })
        .addTo(map).bindTooltip("CPCB station").bindPopup(`<b>${s.name}</b><br>CPCB station · ${s.lat}, ${s.lon}`);
}

function insideRing(pt, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

function distanceToLines(p, lines) {
    let best = Infinity;
    lines.forEach(line => {
        for (let i = 1; i < line.length; i++) {
            const a = line[i - 1], b = line[i], vx = b[0] - a[0], vy = b[1] - a[1];
            const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / (vx * vx + vy * vy || 1)));
            best = Math.min(best, Math.hypot(p[0] - a[0] - t * vx, p[1] - a[1] - t * vy));
        }
    });
    return best;
}

async function showUserLocation(position) {
    const { latitude: lat, longitude: lon, accuracy } = position.coords;
    state.userMarks.forEach(m => m.remove());
    state.userMarks = [];
    let text = `<b>Your location</b><br>${lat.toFixed(5)}, ${lon.toFixed(5)}<br>Accuracy ±${fmt(accuracy, 0)} m`;
    try {
        const basin = await getVector("basin");
        const inside = basin.features.some(f => {
            const g = f.geometry, polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
            return polys.some(rings => insideRing([lon, lat], rings[0]) && !rings.slice(1).some(h => insideRing([lon, lat], h)));
        });
        text += `<br>${inside ? "Inside" : "Outside"} the Jhanji basin`;
        const river = await getVector("river");
        text += `<br>Distance to river centreline: ${fmt(distanceToLines(toMetres([lon, lat]), linesOf(river).map(l => l.map(toMetres))) / 1000)} km`;
    } catch (e) { console.warn(e); }

    const popups = [mapBasin, mapWater].map(map => {
        state.userMarks.push(L.circle([lat, lon], { pane: "marks", interactive: false, radius: accuracy, color: "#1d6fe0", weight: 1, fillOpacity: 0.08 }).addTo(map));
        const dot = L.circleMarker([lat, lon], { pane: "marks", radius: 8, color: "#fff", weight: 3, fillColor: "#1d6fe0", fillOpacity: 1, bubblingMouseEvents: false }).addTo(map).bindPopup(text);
        state.userMarks.push(dot);
        return dot;
    });
    const isWater = $("water").classList.contains("active");
    const map = isWater ? mapWater : mapBasin;
    map.setView([lat, lon], 13);
    popups[isWater ? 1 : 0].openPopup();
    map.getContainer().scrollIntoView({ behavior: "smooth", block: "center" });
}

function setupLocation() {
    const modal = $("locationModal"), close = () => modal.classList.remove("show");
    document.querySelectorAll(".locBtn").forEach(b => b.addEventListener("click", () => modal.classList.add("show")));
    $("locationCancel").addEventListener("click", close);
    modal.addEventListener("click", e => { if (e.target === modal) close(); });
    document.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
    $("locationAllow").addEventListener("click", () => {
        close();
        if (!navigator.geolocation) return showToast("This browser does not support location.");
        showToast("Choose “Allow” in your browser’s location prompt.");
        navigator.geolocation.getCurrentPosition(
            p => safe("Location", () => showUserLocation(p)),
            error => showToast(error.code === 1
                ? "Location is blocked. Click the icon beside the address bar, allow Location, then try again."
                : "Could not determine your location. Check that device location is on."),
            { enableHighAccuracy: true, timeout: 15000 });
    });
}


/* ======================== TABS & THEME ===================== */

function setupTabs() {
    document.querySelectorAll(".tab").forEach(button => button.addEventListener("click", () => {
        const id = button.dataset.tab;
        document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t === button));
        document.querySelectorAll(".page").forEach(p => p.classList.toggle("active", p.id === id));
        setTimeout(() => {
            const map = id === "water" ? mapWater : mapBasin;
            if (!map) return;
            map.invalidateSize();
            if (id === "water" && !state.waterFitted) fitWater();
            Object.values(charts).forEach(c => c.resize());
        }, 60);
        document.querySelector("main").scrollIntoView({ behavior: "smooth" });
    }));
}

function applyTheme(dark) {
    document.documentElement.classList.toggle("dark", dark);
    $("themeBtn").textContent = dark ? "☀ Light mode" : "☾ Dark mode";
    if (typeof Chart === "undefined") return;
    Chart.defaults.color = dark ? "#b9c8d0" : "#52636e";
    Chart.defaults.borderColor = dark ? "#2d3f49" : "#dce4e9";
    Object.entries(chartConfigs).forEach(([id, config]) => drawChart(id, config));
}

function setupTheme() {
    let saved = null;
    try { saved = localStorage.getItem("jhanji-theme"); } catch (e) { /* storage blocked */ }
    applyTheme(saved === "dark");
    $("themeBtn").addEventListener("click", () => {
        const dark = !document.documentElement.classList.contains("dark");
        applyTheme(dark);
        try { localStorage.setItem("jhanji-theme", dark ? "dark" : "light"); } catch (e) { /* ignore */ }
    });
}


/* ======================== STARTUP ========================== */

document.addEventListener("DOMContentLoaded", () => {
    /* tabs and theme first: they must work even if data or a library fails */
    safe("Tabs", setupTabs);
    safe("Theme", setupTheme);

    if (location.protocol === "file:") showToast("Open with VS Code Live Server or python -m http.server, not by double-clicking.");
    const missing = [["Leaflet", window.L], ["proj4", window.proj4], ["geotiff", window.GeoTIFF], ["shpjs", window.shp], ["Chart.js", window.Chart]]
        .filter(x => !x[1]).map(x => x[0]);
    if (missing.length) showToast("Library not loaded (check internet): " + missing.join(", "));

    safe("Basin map", () => {
        mapBasin = createMap("mapBasin");
        mapBasin.on("click", e => safe("Map click", () => onBasinClick(e)));
        addStation(mapBasin);
    });
    safe("Water map", () => { mapWater = createMap("mapWater"); addStation(mapWater); });

    safe("Layer list", createLayerControls);
    safe("Buffer", () => {
        $("bufferStart").addEventListener("click", () => { setArmed(true); showToast("Click the basin map to place the buffer."); });
        $("bufferClear").addEventListener("click", () => { setArmed(false); resetBuffer(); });
    });
    safe("Location", setupLocation);
    safe("Water tools", setupWaterTools);
    safe("Home button", () => $("basinHome").addEventListener("click", () => safe("Home", async () =>
        mapBasin.fitBounds(L.geoJSON(await getVector("basin")).getBounds(), { padding: [20, 20] }))));

    CONFIG.layers.filter(l => l.type === "vector" && l.on).forEach(layer => safe(layer.name, async () => {
        const shown = await showVector(layer.id, mapBasin, "basin");
        document.querySelector(`[data-layer="${layer.id}"]`).checked = true;
        if (layer.id === "basin") mapBasin.fitBounds(shown.getBounds(), { padding: [20, 20] });
    }));
    safe("Water-map basin", () => showVector("basin", mapWater, "water"));
    /* river line is optional here so that it does not hide the narrow NDTI pixels */
    $("showRiver").addEventListener("change", e => safe("River line", async () => {
        const line = await showVector("river", mapWater, "water");
        line.setStyle({ weight: 1.2, opacity: 0.8 });
        if (!e.target.checked) mapWater.removeLayer(line);
    }));

    safe("Basin area", computeBasinMetrics);
    safe("River length", computeRiverMetrics);
    safe("Stream statistics", computeStreamStats);
    safe("Grid statistics", computeGridStats);
    safe("CPCB data", loadCPCB);
    safe("NDTI", () => loadNDTI().catch(error => {
        $("ndtiIdentify").textContent = "NDTI loading failed: " + error.message;
        throw error;
    }));
});
