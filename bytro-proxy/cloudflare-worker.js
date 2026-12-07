/**
 * Cloudflare Worker — Proxy público da API interna da Bytro (Supremacy 1914)
 *
 * Como publicar gratuitamente (sem precisar deixar o PC ligado):
 * 1. Acesse https://dash.cloudflare.com -> Workers & Pages -> Create Worker
 * 2. Cole este código e clique em "Deploy"
 * 3. Use a URL gerada (ex: https://seu-worker.workers.dev/api/game) no Bunker 3D!
 */

const DEFAULT_HOST = 'xgs1.c.bytro.com';
const DEFAULT_USER_AUTH = '787925a25d0c072c3eaff5c1eff52829475fd506';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
};

async function queryBytro(gameId, stateType, env, startHost = DEFAULT_HOST) {
  let host = startHost;
  for (let i = 0; i < 4; i++) {
    const payload = {
      '@c': 'ultshared.action.UltUpdateGameStateAction',
      gameID: Number(gameId),
      playerID: 0,
      stateType: Number(stateType),
      tstamp: Math.floor(Date.now() / 1000),
      userAuth: env?.BYTRO_USER_AUTH || DEFAULT_USER_AUTH,
    };

    const res = await fetch(`https://${host}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        Accept: 'text/plain, */*; q=0.01',
        Origin: 'https://www.supremacy1914.com',
      },
      body: JSON.stringify(payload),
    });

    const json = await res.json();
    const result = json?.result;

    if (result?.['@c'] === 'ultshared.rpc.UltSwitchServerException') {
      if (result.newHostName) {
        host = result.newHostName;
        continue;
      }
      throw new Error(`Partida #${gameId} não encontrada.`);
    }
    return { host, result };
  }
  throw new Error('Limite de redirecionamento de servidor excedido.');
}

function extractBytroList(val) {
  if (!val) return [];
  if (Array.isArray(val)) {
    if (val.length === 2 && typeof val[0] === 'string' && Array.isArray(val[1])) {
      return val[1];
    }
    return val;
  }
  if (typeof val === 'object') return Object.values(val);
  return [];
}

function decodeBytroBorderB64(b64) {
  if (!b64 || typeof b64 !== 'string') return [];
  try {
    const bin = atob(b64);
    const pts = [];
    for (let i = 0; i + 3 < bin.length; i += 4) {
      pts.push([
        (bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1),
        (bin.charCodeAt(i + 2) << 8) | bin.charCodeAt(i + 3),
      ]);
    }
    return pts;
  } catch {
    return [];
  }
}

function decodeBytroConnectionsB64(b64, landProvinceIds) {
  if (!b64 || typeof b64 !== 'string') return [];
  try {
    const bin = atob(b64);
    const readU32 = (off) =>
      (((bin.charCodeAt(off) << 24) >>> 0) +
        ((bin.charCodeAt(off + 1) << 16) >>> 0) +
        ((bin.charCodeAt(off + 2) << 8) >>> 0) +
        bin.charCodeAt(off + 3)) >>> 0;
    const segs = [];
    const seen = new Set();
    for (let i = 0; i + 19 < bin.length; i += 20) {
      const provId = readU32(i);
      if (landProvinceIds && !landProvinceIds.has(provId)) continue;
      const x1 = Math.round(readU32(i + 4) / 100);
      const y1 = Math.round(readU32(i + 8) / 100);
      const x2 = Math.round(readU32(i + 12) / 100);
      const y2 = Math.round(readU32(i + 16) / 100);
      const key = x1 < x2 || (x1 === x2 && y1 <= y2) ? `${x1},${y1}|${x2},${y2}` : `${x2},${y2}|${x1},${y1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      segs.push([x1, y1, x2, y2]);
    }
    return segs;
  } catch {
    return [];
  }
}

function extractBytroPoly(loc) {
  const raw = loc?.b ?? loc?.borders;
  if (!raw) return undefined;
  if (typeof raw === 'string') {
    const pts = decodeBytroBorderB64(raw);
    return pts.length >= 3 ? pts : undefined;
  }
  if (Array.isArray(raw)) {
    let arr = raw;
    if (raw.length === 2 && typeof raw[0] === 'string') {
      if (typeof raw[1] === 'string') {
        const pts = decodeBytroBorderB64(raw[1]);
        return pts.length >= 3 ? pts : undefined;
      }
      if (Array.isArray(raw[1])) arr = raw[1];
    }
    const pts = arr
      .map((pt) => (Array.isArray(pt) ? [pt[0], pt[1]] : [pt?.x, pt?.y]))
      .filter((pt) => pt[0] != null && pt[1] != null);
    return pts.length >= 3 ? pts : undefined;
  }
  return undefined;
}

async function handleStaticMapApi(mapId) {
  const safeId = String(mapId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    return new Response(JSON.stringify({ ok: false, error: 'mapID inválido.' }), {
      status: 400,
      headers: CORS_HEADERS,
    });
  }
  const baseId = safeId.includes('_') ? safeId.split('_')[0] : '';
  const idVariants = baseId && baseId !== safeId ? [safeId, baseId] : [safeId];
  const staticUrls = [];
  for (const id of idVariants) {
    staticUrls.push(
      `https://static.supremacy1914.com/fileadmin/mapjson/live/${id}.json`,
      `https://static.supremacy1914.com/mapjson/live/${id}.json`,
      `https://static.supremacy1914.com/fileadmin/mapjson/${id}.json`,
      `https://static.supremacy1914.com/mapjson/${id}.json`,
      `https://static1.bytro.com/fileadmin/mapjson/live/${id}.json`,
      `https://www.supremacy1914.com/fileadmin/mapjson/live/${id}.json`
    );
  }
  let rawMap = null;
  let lastStatus = 404;
  for (const u of staticUrls) {
    try {
      const res = await fetch(u, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0 Safari/537.36' },
      });
      lastStatus = res.status;
      if (res.ok) {
        rawMap = await res.json();
        break;
      }
    } catch {}
  }
  if (!rawMap) {
    return new Response(
      JSON.stringify({ ok: false, mapID: safeId, error: `Mapa estático ${safeId} não encontrado na CDN da Bytro (HTTP ${lastStatus}).` }),
      { status: 502, headers: CORS_HEADERS }
    );
  }
  const locs = extractBytroList(rawMap?.locations);
  const provinces = [];
  const landProvinceIds = new Set();
  for (const loc of locs) {
    if (!loc || typeof loc !== 'object') continue;
    const cls = String(loc['@c'] || '');
    if (/sea/i.test(cls) || cls === 'sp') continue;
    const poly = extractBytroPoly(loc);
    if (!poly || poly.length < 3) continue;
    landProvinceIds.add(Number(loc.id));
    provinces.push({
      id: loc.id,
      name: loc.n || `Província #${loc.id}`,
      cx: loc.c?.x ?? loc.p?.x ?? poly[0][0],
      cy: loc.c?.y ?? loc.p?.y ?? poly[0][1],
      poly,
    });
  }
  const connections = decodeBytroConnectionsB64(rawMap?.connections, landProvinceIds);
  return new Response(
    JSON.stringify({
      ok: true,
      mapID: safeId,
      width: rawMap.width || null,
      height: rawMap.height || null,
      provinceCount: provinces.length,
      provinces,
      connections,
    }),
    { status: 200, headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=86400' } }
  );
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const matchMap = url.pathname.match(/^\/api\/map\/([a-zA-Z0-9_-]+)$/);
    if (matchMap) {
      return handleStaticMapApi(matchMap[1]);
    }

    const match = url.pathname.match(/^\/api\/game\/(\d+)$/);
    if (!match) {
      return new Response(
        JSON.stringify({ ok: false, usage: 'GET /api/game/<gameId> ou GET /api/map/<mapId>' }),
        { status: 404, headers: CORS_HEADERS }
      );
    }

    const gameId = match[1];
    try {
      const gameRes = await queryBytro(gameId, 12, env);
      const [playersRes, coalitionsRes, mapRes] = await Promise.allSettled([
        queryBytro(gameId, 1, env, gameRes.host),
        queryBytro(gameId, 2, env, gameRes.host),
        queryBytro(gameId, 3, env, gameRes.host),
      ]);

      const playersMap =
        playersRes.status === 'fulfilled'
          ? playersRes.value.result?.players || playersRes.value.result || {}
          : {};
      const mapState = mapRes.status === 'fulfilled' ? mapRes.value.result : {};
      const locations = extractBytroList(mapState?.map?.locations ?? mapState?.locations);
      const resNames = ['grain', 'fish', 'iron', 'lumber', 'coal', 'oil', 'gas'];

      const provCounts = new Map();
      const moraleSum = new Map();
      const rawProvinces = [];
      let totalProvinces = 0;
      for (const loc of locations) {
        if (!loc || typeof loc !== 'object') continue;
        const cls = String(loc['@c'] || '');
        if (/sea/i.test(cls) || cls === 'sp') continue;
        const owner = loc.o ?? loc.ownerID;
        const morale = typeof loc.m === 'number' ? Math.round(loc.m) : 70;
        if (owner != null && owner > 0) {
          provCounts.set(owner, (provCounts.get(owner) || 0) + 1);
          moraleSum.set(owner, (moraleSum.get(owner) || 0) + morale);
          totalProvinces++;
        }
        rawProvinces.push({
          id: loc.id ?? null,
          name: loc.n || loc.name || `Província #${loc.id ?? '?'}`,
          ownerID: owner ?? 0,
          x: loc.c?.x ?? loc.p?.x ?? loc.x ?? null,
          y: loc.c?.y ?? loc.p?.y ?? loc.y ?? null,
          poly: extractBytroPoly(loc),
          morale,
          resource: resNames[(loc.r ?? loc.resourceType ?? 0) % 7] || 'grain',
          doubleResource: Boolean(loc.rp > 1 || loc.doubleResource),
          spies: [],
        });
      }

      const nationById = new Map();
      const nations = Object.entries(playersMap)
        .filter(([k, p]) => p && typeof p === 'object' && p.nationName && Number(p.playerID ?? k) > 0)
        .map(([k, p]) => {
          const pid = Number(p.playerID ?? k);
          const provinces = provCounts.get(pid) ?? p.provinces ?? 0;
          const avgMorale = provinces > 0 && moraleSum.has(pid) ? Math.round(moraleSum.get(pid) / provinces) : Math.round(p.averageNationalMorale ?? p.averageMorale ?? 70);
          const n = {
            playerID: pid,
            name: p.nationName,
            playerName: p.userName || (p.computerPlayer ? 'IA' : 'Inativo'),
            type: p.userName && !p.computerPlayer && !p.defeated ? 'Jogável' : 'IA',
            provinces,
            pct: totalProvinces ? Number(((provinces / totalProvinces) * 100).toFixed(2)) : 0,
            avgMorale,
            teamID: p.teamID ?? null,
            labelX: p.nationLabelCoord?.x ?? null,
            labelY: p.nationLabelCoord?.y ?? null,
          };
          nationById.set(pid, n);
          return n;
        })
        .sort((a, b) => b.provinces - a.provinces);

      const provinces = rawProvinces
        .filter((p) => p.ownerID > 0 || p.x != null || p.poly)
        .map((p) => ({ ...p, ownerName: nationById.get(p.ownerID)?.name || 'Neutro' }));

      const mapID = mapState?.map?.mapID ?? mapState?.mapID ?? gameRes.result?.mapID ?? null;

      return new Response(
        JSON.stringify({
          ok: true,
          gameId: Number(gameId),
          mapID: mapID != null ? String(mapID) : null,
          shardHost: gameRes.host,
          fetchedAt: new Date().toISOString(),
          day: gameRes.result?.dayOfGame ?? gameRes.result?.day ?? null,
          totalProvinces,
          nations,
          provinces,
          coalitions:
            coalitionsRes.status === 'fulfilled'
              ? Object.values(coalitionsRes.value.result?.teams || {})
              : [],
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, gameId: Number(gameId), error: err.message }),
        { status: 502, headers: CORS_HEADERS }
      );
    }
  },
};
