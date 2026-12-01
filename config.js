"use strict";

/* =====================================================================
   JHANJI GEOINT — SETTINGS
   Edit this file to change file names, colours, units and class breaks.

   HOW TO MATCH YOUR ArcGIS PRO COLOURS (any raster)
   Option 1: add "classes" to a layer. Each max is the UPPER value of a class:
       classes: [
           { max: 100,  color: "#38a800", label: "50 – 100" },
           { max: 200,  color: "#ffff00", label: "100 – 200" },
           { max: 1000, color: "#ff0000", label: "> 200" }
       ],
   Option 2: put a .clr colour-map file (lines of: value R G B) in
   data/rasters/ and add   clr: "MyLayer.clr"   to the layer.
   (A .clr works for whole-number rasters.)
   A colour table stored inside a TIFF is used automatically.
   ===================================================================== */

const CONFIG = {

    mapCenter: [26.8, 94.5],
    mapZoom: 10,

    folders: {
        vectors: "data/vectors/",
        rasters: "data/rasters/",
        water: "data/water/"
    },

    /* CRS used for area / length, and for rasters that carry no CRS tag */
    projectEpsg: 32646,

    /* stretch: "percent" = 2–98 % clip, "minmax" = full range, "log" = log scale
       validMin: values below this are treated as NoData                       */
    layers: [
        { id: "basin", name: "Jhanji Basin Boundary", type: "vector",
          file: "Jhanji_Basin_UTM46N.zip", description: "Delineated Jhanji River Basin boundary.",
          swatch: "#102d45", on: true },

        { id: "dem", name: "Digital Elevation Model (DEM)", type: "raster",
          file: "Jhanjhi_Basin_DEM_FILL.tif", description: "Filled Digital Elevation Model.",
          units: "m", stretch: "minmax",
          ramp: ["#1a6b3c", "#7fbf5b", "#f2e88f", "#c9893f", "#7d4a2a", "#ffffff"] },

        { id: "slope", name: "Slope", type: "raster",
          file: "SLOPE_JHANJI_BASIN.tif", description: "Terrain gradient derived from the filled DEM.",
          units: "slope units as exported (degrees or %)", stretch: "percent", validMin: 0,
          ramp: ["#267300", "#98e600", "#ffff00", "#ffaa00", "#e60000"] },

        { id: "aspect", name: "Aspect", type: "raster",
          file: "ASPECT_JHANJI_BASIN.tif", description: "Compass direction of the steepest downslope. Standard ArcGIS aspect colours.",
          units: "degrees", validMin: -1, validMax: 360 },

        { id: "flow", name: "Flow Accumulation", type: "raster",
          file: "Jhanjhi_Flow_Accumulation_Basin.tif", description: "Number of upstream cells draining into each cell (log colour scale).",
          units: "upstream cells", stretch: "log", validMin: 0,
          ramp: ["#f7fbff", "#c6dbef", "#6baed6", "#2171b5", "#08306b"] },

        /* Use ONLY the continuous soil-loss raster (A), not RUSLE_soil_loss_class.tif */
        { id: "rusle", name: "RUSLE — Annual Soil Loss (A)", type: "raster",
          file: "RUSLE_soil_loss_A.tif", description: "Continuous modelled annual soil loss (log colour scale). Model output, not a field measurement.",
          units: "RUSLE A (normally t/ha/yr — confirm)", stretch: "log", validMin: 0,
          ramp: ["#38a800", "#b0e000", "#ffff00", "#ff9900", "#d7191c"] },

        { id: "rainfall", name: "Mean Rainfall (CHIRPS 2015–2025)", type: "raster",
          file: "CHIRPS_MEAN_2015_2025.tif", description: "Mean rainfall derived from CHIRPS.",
          units: "mm (confirm annual or other period)", stretch: "minmax", validMin: 0,
          ramp: ["#d7efff", "#70b9f2", "#0874df", "#073b88"] },

        { id: "drainage", name: "Drainage Density Raster", type: "raster",
          file: "Jhanji_Drainage_Density.tif", description: "Spatial distribution of drainage density.",
          units: "km/km² (confirm)", stretch: "minmax", validMin: 0,
          ramp: ["#ffff00", "#ffbf00", "#ff8000", "#f04400", "#e60000"] },

        { id: "grid", name: "Fishnet-based Drainage Density", type: "vector",
          file: "Jhanji_Hydrological_Grid_Final.zip", description: "Fishnet grid classified on the Drain_Dens field.",
          swatch: "#ff8000", field: "Drain_Dens",
          classes: [
              { max: 0.213945, color: "#ffff00" },
              { max: 0.563315, color: "#ffbf00" },
              { max: 0.922169, color: "#ff8000" },
              { max: 1.329142, color: "#f04400" },
              { max: Infinity, color: "#e60000" }
          ] },

        { id: "stream", name: "Stream Network / Stream Order", type: "vector",
          file: "Jhanji_Stream_Order_Lines.zip", description: "Extracted drainage network. Line width and shade increase with stream order.",
          swatch: "#2387c8",
          /* If your order column is not detected, type its exact name here */
          orderField: "" },

        { id: "river", name: "Jhanji River Centreline", type: "vector",
          file: "Jhanji_River.zip", description: "Main Jhanji River centreline.",
          swatch: "#00a6fb", on: true }
    ],

    ndti: {
        file: "Jhanji_NDTI_Classification_2025.tif",
        classes: [
            { value: 0, label: "Very Low Relative NDTI",  range: "-0.4126 to 0.0381", color: "#3182bd", expected: 4543 },
            { value: 1, label: "Low Relative NDTI",       range: "0.0381 to 0.0653",  color: "#9ecae1", expected: 4538 },
            { value: 2, label: "Moderate Relative NDTI",  range: "0.0653 to 0.0800",  color: "#ffffb2", expected: 4540 },
            { value: 3, label: "High Relative NDTI",      range: "0.0800 to 0.0921",  color: "#fdae6b", expected: 4540 },
            { value: 4, label: "Very High Relative NDTI", range: "0.0921 to 0.1943",  color: "#e31a1c", expected: 4540 }
        ],
        highValues: [3, 4]
    },

    cpcb: {
        file: "Jhanji_all_observations_master.csv",
        station: { name: "Jhanji at N.H. Crossing, Jorhat", lat: 26.846906, lon: 94.492244 },

        /* key = value in the CSV "Parameter" column */
        parameters: [
            { key: "Turbidity", name: "Turbidity", unit: "NTU", high: 5,
              limit: "≤ 5 NTU (IS 10500 drinking-water permissible; 1 NTU acceptable). Reference only: not a river standard." },
            { key: "pH", name: "pH", unit: "pH", low: 6.5, high: 8.5,
              limit: "6.5 – 8.5 (CPCB bathing water)" },
            { key: "DO", name: "Dissolved Oxygen", unit: "mg/L", low: 5,
              limit: "≥ 5 mg/L (CPCB bathing water)" },
            { key: "BOD", name: "BOD", unit: "mg/L", high: 3,
              limit: "≤ 3 mg/L (CPCB bathing water)" },
            { key: "Fecal_coliform", name: "Fecal Coliform", unit: "MPN/100 mL", high: 500,
              limit: "≤ 500 desirable; 2500 maximum permissible (CPCB bathing water)" },
            { key: "Electrical_conductivity", name: "Electrical Conductivity", unit: "µS/cm", high: 2250,
              limit: "≤ 2250 (CPCB class E, irrigation)" },
            { key: "Total_solids", name: "Total Solids", unit: "mg/L",
              limit: "No limit applied" }
        ]
    }
};
