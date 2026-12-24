// 24/7 Background Doppler Radar Logger (GitHub Actions -> Firebase RTDB)
// Samples RainViewer z=7 raw dBZ PNG tiles at the farm's GPS coordinates
// using only Node.js built-ins (fetch + zlib), with zero external packages.

import zlib from "node:zlib";

const RTDB_BASE = "https://kh-agrifarm-default-rtdb.asia-southeast1.firebasedatabase.app";
const DEFAULT_LOC = {
  name: "Tanjong Karang",
  lat: 3.4199278562705193,
  lon: 101.20340488628737
};

function latLonToTilePixel(lat, lon, z = 7) {
  const n = 2 ** z;
  const xFloat = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const yFloat = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  const x = Math.max(0, Math.min(n - 1, Math.floor(xFloat)));
  const y = Math.max(0, Math.min(n - 1, Math.floor(yFloat)));
  const px = Math.max(0, Math.min(255, Math.floor((xFloat - x) * 256)));
  const py = Math.max(0, Math.min(255, Math.floor((yFloat - y) * 256)));
  return { z, x, y, px, py };
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngRgba(buf) {
  // Verify PNG signature
  if (buf.length < 8 || buf[0] !== 137 || buf[1] !== 80 || buf[2] !== 78 || buf[3] !== 71) {
    throw new Error("Invalid PNG signature");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length) break;

    if (type === "IHDR") {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === "PLTE") {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }

  if (bitDepth !== 8) throw new Error(`Unsupported bitDepth: ${bitDepth}`);
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = colorType === 6 ? 4 : colorType === 4 ? 2 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const unfiltered = Buffer.alloc(height * stride);

  for (let row = 0; row < height; row++) {
    const filterType = raw[row * (stride + 1)];
    const srcStart = row * (stride + 1) + 1;
    const dstStart = row * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[srcStart + i];
      const a = i >= bpp ? unfiltered[dstStart + i - bpp] : 0;
      const b = row > 0 ? unfiltered[dstStart - stride + i] : 0;
      const c = row > 0 && i >= bpp ? unfiltered[dstStart - stride + i - bpp] : 0;
      let val = x;
      if (filterType === 1) val = (x + a) & 0xff;
      else if (filterType === 2) val = (x + b) & 0xff;
      else if (filterType === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
      unfiltered[dstStart + i] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const out = i * 4;
    if (colorType === 6) {
      rgba[out] = unfiltered[out];
      rgba[out + 1] = unfiltered[out + 1];
      rgba[out + 2] = unfiltered[out + 2];
      rgba[out + 3] = unfiltered[out + 3];
    } else if (colorType === 2) {
      const s = i * 3;
      rgba[out] = unfiltered[s];
      rgba[out + 1] = unfiltered[s + 1];
      rgba[out + 2] = unfiltered[s + 2];
      rgba[out + 3] = 255;
    } else if (colorType === 4) {
      const s = i * 2;
      rgba[out] = rgba[out + 1] = rgba[out + 2] = unfiltered[s];
      rgba[out + 3] = unfiltered[s + 1];
    } else if (colorType === 3 && palette) {
      const idx = unfiltered[i];
      rgba[out] = palette[idx * 3] ?? 0;
      rgba[out + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[out + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[out + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else {
      rgba[out] = rgba[out + 1] = rgba[out + 2] = unfiltered[i];
      rgba[out + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function classifyDbz(dbz) {
  if (dbz <= 0) return "none";
  if (dbz >= 45) return "heavy";
  if (dbz >= 33) return "moderate";
  return "light";
}

function sampleRegion(rgba, width, height, cx, cy, radiusPx) {
  let maxDbz = 0;
  let hitCount = 0;
  let totalCount = 0;
  for (let dy = -radiusPx; dy <= radiusPx; dy++) {
    for (let dx = -radiusPx; dx <= radiusPx; dx++) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      totalCount++;
      const idx = (y * width + x) * 4;
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2], a = rgba[idx + 3];
      if (a > 65) {
        let dbz = 0;
        if (r >= 180 && g < 100) dbz = 52;
        else if (r >= 200 && g >= 100 && g < 175 && b < 90) dbz = 46;
        else if (r >= 190 && g >= 175 && b < 110) dbz = 40;
        else if (b >= 150 && r < 100 && g < 140) dbz = 33;
        else if (b >= 120 && r < 130) dbz = 24;
        if (dbz > 0) {
          hitCount++;
          if (dbz > maxDbz) maxDbz = dbz;
        }
      }
    }
  }
  return {
    echo: classifyDbz(maxDbz),
    maxDbz,
    coveragePct: totalCount ? Math.round((hitCount / totalCount) * 100) : 0
  };
}

async function analyzeFrame(host, path, loc) {
  const { z, x, y, px, py } = latLonToTilePixel(loc.lat, loc.lon, 7);
  const url = `${host}${path}/256/${z}/${x}/${y}/2/0_0.png`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Tile HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const { width, height, rgba } = decodePngRgba(buf);
  const overhead = sampleRegion(rgba, width, height, px, py, 1); // ~1.5 km
  const nearby = sampleRegion(rgba, width, height, px, py, 5);   // ~6 km
  return { overhead, nearby };
}

async function main() {
  let loc = DEFAULT_LOC;
  try {
    const prefsRes = await fetch(`${RTDB_BASE}/app_prefs.json`);
    if (prefsRes.ok) {
      const prefs = await prefsRes.json();
      if (prefs?.stationLoc && Number.isFinite(Number(prefs.stationLoc.lat)) && Number.isFinite(Number(prefs.stationLoc.lon))) {
        loc = {
          name: prefs.stationLoc.name || DEFAULT_LOC.name,
          lat: Number(prefs.stationLoc.lat),
          lon: Number(prefs.stationLoc.lon)
        };
      }
    }
  } catch (_) {}

  const mapsRes = await fetch("https://api.rainviewer.com/public/weather-maps.json");
  if (!mapsRes.ok) throw new Error(`RainViewer maps HTTP ${mapsRes.status}`);
  const maps = await mapsRes.json();
  const host = maps.host || "https://tilecache.rainviewer.com";
  const past = maps.radar?.past || [];
  const nowcast = maps.radar?.nowcast || [];
  if (past.length === 0) throw new Error("No past radar frames");

  const latestPast = past[past.length - 1];
  const liveAnalysis = await analyzeFrame(host, latestPast.path, loc);

  let nowcastEcho = "none";
  if (nowcast.length > 0) {
    const ncFrame = nowcast[Math.min(1, nowcast.length - 1)]; // ~+20m
    try {
      const ncAnalysis = await analyzeFrame(host, ncFrame.path, loc);
      nowcastEcho = ncAnalysis.nearby.echo;
    } catch (_) {}
  }

  const tsMs = latestPast.time * 1000;
  const livePayload = {
    ts: tsMs,
    overheadEcho: liveAnalysis.overhead.echo,
    nearbyEcho: liveAnalysis.nearby.echo,
    nowcastEcho,
    maxDbz: liveAnalysis.nearby.maxDbz,
    overheadDbz: liveAnalysis.overhead.maxDbz,
    coveragePct: liveAnalysis.nearby.coveragePct,
    lat: loc.lat,
    lon: loc.lon,
    locName: loc.name,
    updatedAt: Date.now()
  };

  console.log("Radar analysis:", JSON.stringify(livePayload));

  await fetch(`${RTDB_BASE}/radar_live/weather-01.json`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(livePayload)
  });

  // Backfill all past frames (~2 hours of 10-min frames) into radar_history
  for (const frame of past) {
    try {
      const fTs = frame.time * 1000;
      const fAnalysis = frame.time === latestPast.time ? liveAnalysis : await analyzeFrame(host, frame.path, loc);
      await fetch(`${RTDB_BASE}/radar_history/${fTs}.json`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ts: fTs,
          overheadEcho: fAnalysis.overhead.echo,
          nearbyEcho: fAnalysis.nearby.echo,
          maxDbz: fAnalysis.nearby.maxDbz
        })
      });
    } catch (_) {}
  }

  // Prune radar_history older than 48 hours
  try {
    const histRes = await fetch(`${RTDB_BASE}/radar_history.json?shallow=true`);
    if (histRes.ok) {
      const keys = Object.keys((await histRes.json()) || {});
      const cutoff = Date.now() - 48 * 3600 * 1000;
      const oldKeys = keys.filter(k => Number(k) < cutoff);
      for (const k of oldKeys.slice(0, 30)) {
        await fetch(`${RTDB_BASE}/radar_history/${k}.json`, { method: "DELETE" });
      }
    }
  } catch (_) {}
}

main().catch(err => {
  console.error("Radar logger failed:", err);
  process.exit(1);
});
