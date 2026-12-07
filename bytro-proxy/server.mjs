/**
 * Bytro / Supremacy 1914 Live Proxy Server (estilo Manolo Bot)
 * Zero dependências externas — requer Node.js 18+
 *
 * Como usar no seu PC:
 *   node server.mjs
 *
 * Endpoints:
 *   GET  /                     -> Abre o Bunker 3D (se supremacy_1914_war_room_3d.html estiver na pasta pai)
 *   GET  /api/game/:gameId     -> Consulta dados públicos da partida na Bytro (com cache + descoberta de shard)
 *   GET  /api/raw/:gameId/:st  -> Retorna o JSON bruto de um stateType específico (1, 2, 3, 4, 5, 12)
 *
 * Variáveis de ambiente opcionais:
 *   PORT=3000
 *   BYTRO_DEFAULT_HOST=xgs1.c.bytro.com
 *   BYTRO_USER_AUTH=...   (caso a Bytro exija um hash de sessão atualizado)
 *   BYTRO_COOKIE=...      (opcional)
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DEFAULT_HOST = process.env.BYTRO_DEFAULT_HOST || 'xgs1.c.bytro.com';
const DEFAULT_USER_AUTH =
  process.env.BYTRO_USER_AUTH || '787925a25d0c072c3eaff5c1eff52829475fd506';
const DEFAULT_COOKIE = process.env.BYTRO_COOKIE || '';

// Cache em memória: gameId -> { host, updatedAt }
const shardCache = new Map();
// Cache de respostas (30 segundos) para evitar flood na Bytro
const responseCache = new Map();
const CACHE_TTL_MS = 30_000;

/**
 * Envia uma ação UltUpdateGameStateAction para o servidor da Bytro
 * e segue automaticamente o redirecionamento UltSwitchServerException.
 */
async function queryBytroState(gameId, stateType, options = {}) {
  const numericId = Number(String(gameId).replace(/\D/g, ''));
  if (!numericId) throw new Error('ID de partida inválido.');

  let host = shardCache.get(numericId)?.host || DEFAULT_HOST;
  const maxRedirects = 4;

  for (let attempt = 0; attempt < maxRedirects; attempt++) {
    const payload = {
      '@c': 'ultshared.action.UltUpdateGameStateAction',
      gameID: numericId,
      playerID: Number(options.playerID ?? 0),
      stateType: Number(stateType),
      tstamp: Math.floor(Date.now() / 1000),
      userAuth: options.userAuth || DEFAULT_USER_AUTH,
    };

    if (options.day != null) {
      payload.option = Number(options.day);
    }

    const headers = {
      'Content-Type': 'application/json;charset=UTF-8',
      Accept: 'text/plain, */*; q=0.01',
      Origin: 'https://www.supremacy1914.com',
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    };
    if (options.cookie || DEFAULT_COOKIE) {
      headers.Cookie = options.cookie || DEFAULT_COOKIE;
    }

    let res;
    let lastErr;
    // Tenta HTTPS primeiro; se falhar, tenta HTTP
    for (const scheme of ['https', 'http']) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        res = await fetch(`${scheme}://${host}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.ok) break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!res) {
      throw new Error(
        `Falha de conexão com ${host}: ${lastErr?.message || 'sem resposta'}`
      );
    }

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Resposta inesperada da Bytro (${res.status}): ${text.slice(0, 200)}`);
    }

    const result = json?.result;
    if (result?.['@c'] === 'ultshared.rpc.UltSwitchServerException') {
      if (result.newHostName) {
        host = result.newHostName;
        shardCache.set(numericId, { host, updatedAt: Date.now() });
        continue; // Repete no servidor correto
      }
      throw new Error(`Partida #${numericId} não encontrada nos servidores da Bytro.`);
    }

    shardCache.set(numericId, { host, updatedAt: Date.now() });
    return { host, result };
  }

  throw new Error('Excedido o limite de redirecionamentos de servidor da Bytro.');
}

const staticMapCache = new Map();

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
    const buf = Buffer.from(b64, 'base64');
    const pts = [];
    for (let i = 0; i + 3 < buf.length; i += 4) {
      pts.push([buf.readUInt16BE(i), buf.readUInt16BE(i + 2)]);
    }
    return pts;
  } catch {
    return [];
  }
}

function decodeBytroConnectionsB64(b64, landProvinceIds) {
  if (!b64 || typeof b64 !== 'string') return [];
  try {
    const buf = Buffer.from(b64, 'base64');
    const segs = [];
    const seen = new Set();
    for (let i = 0; i + 19 < buf.length; i += 20) {
      const provId = buf.readUInt32BE(i);
      if (landProvinceIds && !landProvinceIds.has(provId)) continue;
      const x1 = Math.round(buf.readUInt32BE(i + 4) / 100);
      const y1 = Math.round(buf.readUInt32BE(i + 8) / 100);
      const x2 = Math.round(buf.readUInt32BE(i + 12) / 100);
      const y2 = Math.round(buf.readUInt32BE(i + 16) / 100);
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

/**
 * Normaliza os blocos da Bytro (stateType 1, 2, 3, 12) para o formato do Bunker 3D.
 */
function normalizeMatchData(gameId, host, states) {
  const gameInfo = states.game || {};
  const playersMap = states.players?.players || states.players || {};
  const teamsMap = states.coalitions?.teams || {};
  const mapState = states.map || {};
  const locations = extractBytroList(mapState?.map?.locations ?? mapState?.locations);
  const resNames = ['grain', 'fish', 'iron', 'lumber', 'coal', 'oil', 'gas'];

  // Conta províncias por playerID (owner -> o)
  const provinceCountByOwner = new Map();
  const moraleSumByOwner = new Map();
  const rawProvinces = [];
  let totalProvinces = 0;
  for (const loc of locations) {
    if (!loc || typeof loc !== 'object') continue;
    const cls = String(loc['@c'] || '');
    if (/sea/i.test(cls) || cls === 'sp') continue;
    const owner = loc.o ?? loc.ownerID;
    const morale = typeof loc.m === 'number' ? Math.round(loc.m) : 70;
    if (owner != null && owner > 0) {
      provinceCountByOwner.set(owner, (provinceCountByOwner.get(owner) || 0) + 1);
      moraleSumByOwner.set(owner, (moraleSumByOwner.get(owner) || 0) + morale);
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

  // Extrai lista de nações/jogadores (exclui observador playerID <= 0)
  const nations = [];
  const nationById = new Map();
  for (const [key, p] of Object.entries(playersMap)) {
    if (!p || typeof p !== 'object' || !p.nationName) continue;
    const pid = Number(p.playerID ?? key);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const provs = provinceCountByOwner.get(pid) ?? p.provinces ?? 0;
    const avgMorale = provs > 0 && moraleSumByOwner.has(pid) ? Math.round(moraleSumByOwner.get(pid) / provs) : Math.round(p.averageNationalMorale ?? p.averageMorale ?? 70);
    const isHuman = Boolean(p.userName && !p.computerPlayer && !p.defeated);
    const nObj = {
      playerID: pid,
      name: p.nationName,
      playerName: p.userName || (p.computerPlayer ? 'IA' : 'Inativo'),
      type: isHuman ? 'Jogável' : 'IA',
      defeated: Boolean(p.defeated),
      provinces: provs,
      pct: totalProvinces > 0 ? Number(((provs / totalProvinces) * 100).toFixed(2)) : 0,
      avgMorale,
      teamID: p.teamID ?? null,
      labelX: p.nationLabelCoord?.x ?? null,
      labelY: p.nationLabelCoord?.y ?? null,
    };
    nations.push(nObj);
    nationById.set(pid, nObj);
  }

  const provinces = rawProvinces
    .filter((p) => p.ownerID > 0 || p.x != null || p.poly)
    .map((p) => ({ ...p, ownerName: nationById.get(p.ownerID)?.name || 'Neutro' }));

  // Extrai coalizões
  const coalitions = [];
  for (const [tid, team] of Object.entries(teamsMap)) {
    if (!team || typeof team !== 'object' || !team.name) continue;
    coalitions.push({
      teamID: Number(tid),
      name: team.name,
      leaderID: team.leaderID ?? null,
      members: nations.filter((n) => n.teamID === Number(tid)).map((n) => n.name),
    });
  }

  const mapID = mapState?.map?.mapID ?? mapState?.mapID ?? gameInfo?.mapID ?? null;

  return {
    ok: true,
    gameId: Number(gameId),
    mapID: mapID != null ? String(mapID) : null,
    shardHost: host,
    fetchedAt: new Date().toISOString(),
    day: gameInfo.dayOfGame ?? gameInfo.day ?? null,
    scenarioID: gameInfo.scenarioID ?? null,
    timeScale: gameInfo.timeScale ?? null,
    totalProvinces,
    nations: nations.sort((a, b) => b.provinces - a.provinces),
    provinces,
    coalitions,
  };
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(data, null, 2));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  // Serve o arquivo HTML do Bunker 3D localmente
  if (pathname === '/' || pathname === '/index.html') {
    const htmlPath = path.resolve(__dirname, '..', 'public', 'index.html');
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(htmlPath).pipe(res);
    }
    return sendJson(res, 200, {
      service: 'Bytro Supremacy 1914 Proxy',
      usage: 'GET /api/game/<gameId>, GET /api/map/<mapId> ou GET /api/raw/<gameId>/<stateType>',
    });
  }

  // Endpoint de mapa estático oficial da Bytro: GET /api/map/:mapId
  const matchMap = pathname.match(/^\/api\/map\/([a-zA-Z0-9_-]+)$/);
  if (matchMap) {
    const safeId = matchMap[1];
    if (staticMapCache.has(safeId)) {
      return sendJson(res, 200, staticMapCache.get(safeId));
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
        const r = await fetch(u, {
          headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/126.0.0.0 Safari/537.36' },
        });
        lastStatus = r.status;
        if (r.ok) {
          rawMap = await r.json();
          break;
        }
      } catch {}
    }
    if (!rawMap) {
      return sendJson(res, 502, {
        ok: false,
        mapID: safeId,
        error: `Mapa estático ${safeId} não encontrado na CDN da Bytro (HTTP ${lastStatus}).`,
      });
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
    const payload = {
      ok: true,
      mapID: safeId,
      width: rawMap.width || null,
      height: rawMap.height || null,
      provinceCount: provinces.length,
      provinces,
      connections: decodeBytroConnectionsB64(rawMap?.connections, landProvinceIds),
    };
    staticMapCache.set(safeId, payload);
    return sendJson(res, 200, payload);
  }

  // Endpoint principal: GET /api/game/:gameId
  const matchGame = pathname.match(/^\/api\/game\/(\d+)$/);
  if (matchGame) {
    const gameId = matchGame[1];
    const bypassCache = urlObj.searchParams.get('fresh') === '1';
    const cached = responseCache.get(gameId);
    if (!bypassCache && cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return sendJson(res, 200, { ...cached.data, cached: true });
    }

    try {
      // 1) Primeiro descobre o shard com stateType 12 (leve)
      const gameRes = await queryBytroState(gameId, 12);
      // 2) Depois busca jogadores (1), coalizões (2) e mapa/províncias (3) em paralelo
      const [playersRes, coalitionsRes, mapRes] = await Promise.allSettled([
        queryBytroState(gameId, 1),
        queryBytroState(gameId, 2),
        queryBytroState(gameId, 3),
      ]);

      const normalized = normalizeMatchData(gameId, gameRes.host, {
        game: gameRes.result,
        players: playersRes.status === 'fulfilled' ? playersRes.value.result : null,
        coalitions: coalitionsRes.status === 'fulfilled' ? coalitionsRes.value.result : null,
        map: mapRes.status === 'fulfilled' ? mapRes.value.result : null,
      });

      responseCache.set(gameId, { ts: Date.now(), data: normalized });
      return sendJson(res, 200, normalized);
    } catch (err) {
      return sendJson(res, 502, {
        ok: false,
        gameId: Number(gameId),
        error: err.message,
        hint: 'Verifique se o ID da partida existe ou se a Bytro exige um userAuth/Cookie atualizado.',
      });
    }
  }

  // Endpoint raw de diagnóstico: GET /api/raw/:gameId/:stateType
  const matchRaw = pathname.match(/^\/api\/raw\/(\d+)\/(\d+)$/);
  if (matchRaw) {
    try {
      const { host, result } = await queryBytroState(matchRaw[1], Number(matchRaw[2]));
      return sendJson(res, 200, { ok: true, shardHost: host, stateType: Number(matchRaw[2]), result });
    } catch (err) {
      return sendJson(res, 502, { ok: false, error: err.message });
    }
  }

  sendJson(res, 404, { ok: false, error: 'Rota não encontrada.' });
});

server.listen(PORT, () => {
  console.log(`\n[Bunker 3D • Bytro Proxy] Rodando em http://localhost:${PORT}`);
  console.log(`  • Bunker 3D:     http://localhost:${PORT}/`);
  console.log(`  • API Partida:   http://localhost:${PORT}/api/game/10974416`);
  console.log(`  • API Bruta:     http://localhost:${PORT}/api/raw/10974416/12\n`);
});
