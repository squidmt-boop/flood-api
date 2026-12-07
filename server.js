import http from "node:http";

const PORT = process.env.PORT || 3000;

// ==================== 在這裡填入你的授權碼（留空時會安全略過並提示） ====================
const CWA_API_KEY = process.env.CWA_API_KEY || ""; // 填入中央氣象署開放資料授權碼
const WRA_FLOOD_ALERT_URL = process.env.WRA_FLOOD_ALERT_URL || "https://nat.gov.tw";
const WRA_API_KEY = process.env.WRA_API_KEY || "";
// ================================================================================

// 簡單快取（2 分鐘），避免短時間內重複請求政府 API
let cache = {
  cwaData: null,
  cwaFetchedAt: 0,
  wraData: null,
  wraFetchedAt: 0
};
const CACHE_TTL_MS = 2 * 60 * 1000;

// 從例如「臺北市大安區學府里」抓出縣市與鄉鎮區
function parseLocation(locationStr = "") {
  const countyMatch = locationStr.match(/([^\s台臺]+?[台臺][^\s縣市]+?[縣市]|[^\s]{2,3}[縣市])/);
  const townMatch = locationStr.match(/([^\s縣市台臺]+?[區鄉鎮市])/);
  return {
    raw: locationStr.trim(),
    county: countyMatch ? countyMatch[1].replace(/台/g, "臺") : "",
    town: townMatch ? townMatch[1].replace(/台/g, "臺") : ""
  };
}

// 1. 抓取中央氣象署自動雨量站資料（O-A0002-001）
async function getCwaRainfall(loc) {
  if (!CWA_API_KEY) {
    return { ok: false, reason: "未填寫 CWA_API_KEY", rain1h: 0, stationName: "" };
  }

  const now = Date.now();
  if (!cache.cwaData || now - cache.cwaFetchedAt > CACHE_TTL_MS) {
    const url = new URL("https://opendata.cwa.gov.tw/api/v1/rest/datastore/O-A0002-001");
    url.searchParams.set("Authorization", CWA_API_KEY);
    url.searchParams.set("format", "JSON");

    const res = await fetch(url.toString());
    if (!res.ok) {
      throw new Error(`氣象署 API 錯誤 (HTTP ${res.status})`);
    }
    const json = await res.json();
    cache.cwaData = json?.records?.Station || [];
    cache.cwaFetchedAt = now;
  }

  const stations = cache.cwaData;
  const targetCounty = loc.county.replace(/臺/g, "");
  const targetTown = loc.town;

  // 依「鄉鎮區 + 縣市」優先比對，找不到再退回「縣市」
  let matched = stations.filter((s) => {
    const c = (s?.GeoInfo?.CountyName || "").replace(/臺/g, "");
    const t = s?.GeoInfo?.TownName || "";
    if (targetCounty && targetTown) return c.includes(targetCounty) && t.includes(targetTown);
    if (targetTown) return t.includes(targetTown);
    if (targetCounty) return c.includes(targetCounty);
    return false;
  });

  if (!matched.length && targetCounty) {
    matched = stations.filter((s) => (s?.GeoInfo?.CountyName || "").replace(/臺/g, "").includes(targetCounty));
  }

  const pool = matched.length ? matched : stations;
  let maxRain1h = 0;
  let bestStation = "";

  for (const st of pool) {
    const rawVal =
      st?.RainfallElement?.Past1hr?.Precipitation ??
      st?.RainfallElement?.Now?.Precipitation ??
      0;
    const num = Number(rawVal);
    if (!Number.isNaN(num) && num >= 0 && num > maxRain1h) {
      maxRain1h = num;
      bestStation = st?.StationName || "";
    }
  }

  return {
    ok: true,
    rain1h: maxRain1h,
    stationName: bestStation
  };
}

// 2. 抓取水利署淹水警戒資料（支援回傳 JSON 陣列或物件，自動比對縣市／鄉鎮區）
async function getWraFloodAlert(loc) {
  if (!WRA_FLOOD_ALERT_URL) {
    return { ok: false, reason: "未填寫 WRA_FLOOD_ALERT_URL", alertLevel: "NONE", detail: "" };
  }

  const now = Date.now();
  if (!cache.wraData || now - cache.wraFetchedAt > CACHE_TTL_MS) {
    const url = new URL(WRA_FLOOD_ALERT_URL);
    if (WRA_API_KEY) {
      url.searchParams.set("apiKey", WRA_API_KEY);
      url.searchParams.set("Authorization", WRA_API_KEY);
    }

    const res = await fetch(url.toString(), {
      headers: WRA_API_KEY ? { Authorization: WRA_API_KEY } : {}
    });
    if (!res.ok) {
      throw new Error(`水利署警戒 API 錯誤 (HTTP ${res.status})`);
    }
    const json = await res.json();
    const list = Array.isArray(json)
      ? json
      : (json?.data || json?.records || json?.features || json?.result?.records || []);
    cache.wraData = Array.isArray(list) ? list : [];
    cache.wraFetchedAt = now;
  }

  const targetCounty = loc.county.replace(/臺/g, "");
  const targetTown = loc.town;
  let highestLevel = "NONE"; // NONE < LEVEL_2 < LEVEL_1
  let matchedDetail = "";

  for (const item of cache.wraData) {
    const rowText = JSON.stringify(item);
    const countyHit = !targetCounty || rowText.includes(targetCounty) || rowText.includes(loc.county);
    const townHit = !targetTown || rowText.includes(targetTown);

    if (countyHit && townHit) {
      const levelStr = String(
        item?.AlertLevel ?? item?.alertLevel ?? item?.Level ?? item?.警戒等級 ?? item?.Status ?? rowText
      );

      if (levelStr.includes("一級") || levelStr.toUpperCase().includes("LEVEL_1") || levelStr.includes("1級")) {
        highestLevel = "LEVEL_1";
        matchedDetail = item?.TownName || item?.District || targetTown || targetCounty || "所屬區域";
        break;
      }
      if (
        highestLevel !== "LEVEL_1" &&
        (levelStr.includes("二級") || levelStr.toUpperCase().includes("LEVEL_2") || levelStr.includes("2級"))
      ) {
        highestLevel = "LEVEL_2";
        matchedDetail = item?.TownName || item?.District || targetTown || targetCounty || "所屬區域";
      }
    }
  }

  return {
    ok: true,
    alertLevel: highestLevel,
    detail: matchedDetail
  };
}

// 綜合雨量與水利署警戒，輸出統一的 alertLevel
function mergeAlertLevel(rain1h, wraLevel) {
  if (wraLevel === "LEVEL_1" || rain1h >= 80) return "LEVEL_1";
  if (wraLevel === "LEVEL_2" || rain1h >= 40) return "LEVEL_2";
  return "NONE";
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url || "/", `http://localhost:${PORT}`);
  if (reqUrl.pathname !== "/api/flood-status") {
    res.writeHead(404);
    res.end(JSON.stringify({ error: "Not Found" }));
    return;
  }

  const loc = parseLocation(reqUrl.searchParams.get("location") || "");
  const areaLabel = loc.town || loc.county || loc.raw || "查詢區域";

  const [cwaResult, wraResult] = await Promise.allSettled([
    getCwaRainfall(loc),
    getWraFloodAlert(loc)
  ]);

  const cwa = cwaResult.status === "fulfilled"
    ? cwaResult.value
    : { ok: false, reason: cwaResult.reason?.message || "氣象署查詢失敗", rain1h: 0, stationName: "" };

  const wra = wraResult.status === "fulfilled"
    ? wraResult.value
    : { ok: false, reason: wraResult.reason?.message || "水利署查詢失敗", alertLevel: "NONE", detail: "" };

  const rain1h = cwa.ok ? cwa.rain1h : 0;
  const wraLevel = wra.ok ? wra.alertLevel : "NONE";
  const alertLevel = mergeAlertLevel(rain1h, wraLevel);

  const alertText =
    alertLevel === "LEVEL_1"
      ? "🔴 一級警戒"
      : alertLevel === "LEVEL_2"
        ? "🟡 二級警戒"
        : "🟢 無警戒";

  const notes = [];
  if (cwa.ok) {
    notes.push(`${areaLabel}${cwa.stationName ? `（${cwa.stationName}）` : ""}近 1 小時雨量 ${rain1h} mm`);
  } else {
    notes.push(`雨量未同步（${cwa.reason}）`);
  }

  if (wra.ok) {
    notes.push(`水利署警戒：${wraLevel === "NONE" ? "無" : wraLevel}`);
  } else {
    notes.push(`水利署警戒未同步（${wra.reason}）`);
  }

  res.writeHead(200);
  res.end(
    JSON.stringify({
      area: areaLabel,
      rain1h,
      wraAlertLevel: wraLevel,
      alertLevel,
      summary: `${alertText}｜${notes.join("；")}`
    })
  );
});

server.listen(PORT, () => {
  console.log(`Flood API server running at http://localhost:${PORT}`);
});
