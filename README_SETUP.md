# Jhanji GEOINT — Local WebGIS (HTML / CSS / JS, no GeoServer)

## 1. Install
Replace these in `D:\Mini project\Water\Dashboard` (keep a backup of the old ones):
`index.html`, `styles.css`, `config.js`, `app.js`, `README_SETUP.md`. Your `data` folder stays as it is.

```text
Dashboard/
  index.html  styles.css  config.js  app.js
  data/rasters/  Jhanjhi_Basin_DEM_FILL.tif, SLOPE_JHANJI_BASIN.tif, ASPECT_JHANJI_BASIN.tif,
                 Jhanjhi_Flow_Accumulation_Basin.tif, RUSLE_soil_loss_A.tif, CHIRPS_MEAN_2015_2025.tif,
                 Jhanji_Drainage_Density.tif, Jhanji_NDTI_Classification_2025.tif
  data/vectors/  Jhanji_Basin_UTM46N.zip, Jhanji_River.zip, Jhanji_Stream_Order_Lines.zip,
                 Jhanji_Hydrological_Grid_Final.zip
  data/water/    Jhanji_all_observations_master.csv
```
Note the spelling: the DEM and Flow files use **Jhanjhi**; the others use **Jhanji**.

## 2. Run
VS Code → right-click `index.html` → Open with Live Server (or `python -m http.server 8000`).
Then press **Ctrl + F5** once so the browser drops the old cached files. Internet is needed for libraries and basemaps.

## 3. If a raster does not load
The exact reason appears in the right-hand panel.
* **File not found** – check the name. In File Explorer turn on View → Show → File name extensions.
  `X.tif` is the raster; `X.tif.xml`, `X.tif.aux.xml` and `X.tfw` are helper files.
* **Unsupported CRS** – export as WGS 84 / UTM zone 46N (EPSG:32646).
* **Coloured rectangle around the basin** – the background has no NoData value. In ArcGIS Pro:
  Data → Export Raster → set NoData.
* Anything else: press F12 → Console and copy the red message.

## 4. Matching ArcGIS Pro colours
A GeoTIFF normally does not store the ArcGIS Pro renderer.

| Layer | Colours in this dashboard |
|---|---|
| NDTI | Your five classes and colours from config.js |
| Fishnet density | Your five `Drain_Dens` breaks and colours from config.js |
| Aspect | ArcGIS standard aspect colours (change in `ASPECT` in app.js if yours differ) |
| DEM, slope, flow, RUSLE, rainfall, drainage raster | Dashboard ramps — **replace with your breaks** |
| Vectors | Dashboard line styles |

To match: open the layer's Symbology pane in ArcGIS Pro, note each class upper value and hex colour,
and add `classes: [...]` to that layer in `config.js` (example at the top of the file).
For a stretched renderer, edit `ramp` and `stretch`. The legend and map update together.

Units marked "confirm" in `config.js` (slope, RUSLE, rainfall, drainage density) need checking against your processing.

RUSLE: use only the continuous `RUSLE_soil_loss_A.tif`, not the class raster.

## 5. How the figures are calculated
* Area, perimeter, lengths: planar, in UTM 46N, from your shapefiles.
* Straight-line stretch: greatest distance between line end points. Sinuosity = length ÷ stretch (single unbranched line only).
* Drainage density: total mapped stream length ÷ basin area.
* NDTI area: pixel count × pixel area. Patches: touching pixels (8 directions).
* Buffer: summarises raster cells whose centres fall inside the circle.
  It does **not** model turbidity transport, a plume, or an affected area.
* CPCB statistics, graphs and analysis text are computed from the CSV each time the page loads.
  Reference limits are in `config.js`. Check current official versions before using them in a report.

## 6. Location
Click **My location** → **Allow location** → Allow in the browser prompt. Works on localhost or HTTPS.
If it was blocked earlier, use the icon beside the address bar to allow it.
