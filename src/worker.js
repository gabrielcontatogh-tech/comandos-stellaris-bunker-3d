/**
 * Cloudflare Worker com Static Assets — Bunker 3D + Proxy Bytro Otimizado
 *
 * Otimizações anti-limite Cloudflare:
 * - Cache Edge nativo (caches.default) com TTL de 10 minutos por partida:
 *   mesmo com dezenas de jogadores consultando, faz no máximo 1 chamada à Bytro a cada 10 min.
 * - Consulta consolidada + extração completa (Top 10, Pontuação Econômica, Moral, Espiões, Clãs e Coligações).
 */

const FALLBACK_HOSTS = [
  'xgs200.c.bytro.com',
  'xgs150.c.bytro.com',
  'xgs100.c.bytro.com',
  'xgs50.c.bytro.com',
  'xgs10.c.bytro.com',
  'xgs8.c.bytro.com',
  'xgs1.c.bytro.com',
  'thi-s1914-gs-mpsk.c.bytro.com',
];
const DEFAULT_USER_AUTH = '787925a25d0c072c3eaff5c1eff52829475fd506';
const CACHE_TTL_SECONDS = 600; // 10 minutos de cache no edge da Cloudflare

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
};

function sanitizeHost(raw) {
  if (!raw) return '';
  const cleaned = String(raw).trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  return /^[a-z0-9.-]+\.bytro\.com$/i.test(cleaned) ? cleaned : '';
}

async function postToBytroHost(host, payload) {
  const res = await fetch(`https://${host}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      Accept: 'text/plain, */*; q=0.01',
      Origin: 'https://www.supremacy1914.com',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok || text.includes('error code: 1016') || text.trim().startsWith('<')) {
    return {
      ok: false,
      status: res.status,
      isDnsError: text.includes('1016') || res.status === 530,
      snippet: text.slice(0, 180),
    };
  }

  try {
    return { ok: true, status: res.status, json: JSON.parse(text) };
  } catch {
    return { ok: false, status: res.status, isDnsError: false, snippet: text.slice(0, 180) };
  }
}

async function queryBytro(gameId, stateType, env, opts = {}) {
  const candidates = [];
  const customHost = sanitizeHost(opts.host || env?.BYTRO_DEFAULT_HOST);
  if (customHost) candidates.push(customHost);
  for (const h of FALLBACK_HOSTS) {
    if (!candidates.includes(h)) candidates.push(h);
  }

  let lastError = 'Nenhum servidor Bytro respondeu.';

  for (const initialHost of candidates) {
    let host = initialHost;
    for (let hop = 0; hop < 4; hop++) {
      const payload = {
        '@c': 'ultshared.action.UltUpdateGameStateAction',
        gameID: Number(gameId),
        playerID: Number(opts.playerID || 0),
        tstamp: Math.floor(Date.now() / 1000),
        userAuth: opts.userAuth || env?.BYTRO_USER_AUTH || DEFAULT_USER_AUTH,
      };
      if (stateType != null) payload.stateType = Number(stateType);
      if (opts.siteUserID || env?.BYTRO_SITE_USER_ID) {
        payload.siteUserID = Number(opts.siteUserID || env.BYTRO_SITE_USER_ID);
      }

      const resp = await postToBytroHost(host, payload);
      if (!resp.ok) {
        lastError = resp.isDnsError
          ? `Host ${host} offline/inexistente (DNS 1016)`
          : `Host ${host} retornou HTTP ${resp.status}: ${resp.snippet}`;
        break;
      }

      const result = resp.json?.result;
      if (result?.['@c'] === 'ultshared.rpc.UltSwitchServerException') {
        if (result.newHostName) {
          host = result.newHostName;
          continue;
        }
        throw new Error(`Partida #${gameId} não encontrada no servidor ${host}.`);
      }

      return { host, result };
    }
  }

  throw new Error(
    `${lastError}. Dica mais simples: use a aba "Importar 1-Clique do Jogo" no modal ID Live (zero erro 1016 e libera até espiões!).`
  );
}

function extractBytroList(val) {
  if (!val) return [];
  if (Array.isArray(val)) {
    // Formato Jackson/Bytro: ["java.util.ArrayList", [...]] ou ["java.util.HashSet", [...]]
    if (val.length === 2 && typeof val[0] === 'string' && Array.isArray(val[1])) {
      return val[1];
    }
    return val;
  }
  if (typeof val === 'object') {
    return Object.values(val);
  }
  return [];
}

/**
 * Decodifica o campo Base64 `b` (borders_base_64) oficial da Bytro:
 * pares de inteiros uint16 big-endian (x, y) — 4 bytes por vértice.
 */
function decodeBytroBorderB64(b64) {
  if (!b64 || typeof b64 !== 'string') return [];
  try {
    const bin = atob(b64);
    const len = bin.length;
    const pts = [];
    for (let i = 0; i + 3 < len; i += 4) {
      const x = (bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1);
      const y = (bin.charCodeAt(i + 2) << 8) | bin.charCodeAt(i + 3);
      pts.push([x, y]);
    }
    return pts;
  } catch {
    return [];
  }
}

/**
 * Decodifica o campo Base64 `connections` oficial da Bytro:
 * 20 bytes por segmento (5x uint32 big-endian: provinceId, p1x*100, p1y*100, p2x*100, p2y*100).
 */
function decodeBytroConnectionsB64(b64, landProvinceIds) {
  if (!b64 || typeof b64 !== 'string') return [];
  try {
    const bin = atob(b64);
    const len = bin.length;
    const readU32 = (off) =>
      (((bin.charCodeAt(off) << 24) >>> 0) +
        ((bin.charCodeAt(off + 1) << 16) >>> 0) +
        ((bin.charCodeAt(off + 2) << 8) >>> 0) +
        bin.charCodeAt(off + 3)) >>> 0;
    const segs = [];
    const seen = new Set();
    for (let i = 0; i + 19 < len; i += 20) {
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

/**
 * Normaliza o estado completo da Bytro para o painel de inteligência (estilo Manolo).
 */
function normalizeFullState(gameId, host, raw) {
  const states = raw?.states || raw || {};
  const gameInfo = states['12'] || raw?.game || {};
  const playersMap = states['1']?.players || states['1'] || raw?.players || {};
  const rankingState = states['2'] || raw?.coalitions || {};
  const mapState = states['3'] || raw?.map || {};
  const spyState = states['14'] || states['15'] || raw?.spies || {};

  const teamsMap = {
    ...(states['1']?.teams && typeof states['1'].teams === 'object' ? states['1'].teams : {}),
    ...(rankingState?.teams && typeof rankingState.teams === 'object' ? rankingState.teams : {}),
  };
  const state25 = states['25'] || {};
  const s25Alliances = state25?.idToAllianceMap || state25?.alliances || {};
  for (const [aid, al] of Object.entries(s25Alliances)) {
    if (!al || typeof al !== 'object') continue;
    const prof = al.profile || al;
    const tid = Number(prof.teamID ?? al.allianceID ?? aid);
    if (prof.name && Number.isFinite(tid)) {
      teamsMap[tid] = { teamID: tid, name: String(prof.name).trim(), leaderID: prof.leaderID ?? null };
    }
  }
  const alliancesMap = states['1']?.alliances || raw?.alliances || {};
  const rankingEntries = rankingState?.ranking?.ranking || rankingState?.ranking || {};
  const locations = extractBytroList(mapState?.map?.locations ?? mapState?.locations);

  const extractClanName = (p) => {
    if (!p || typeof p !== 'object') return null;
    const direct =
      p.allianceName ||
      p.allianceShortName ||
      p.allianceTag ||
      p.clanName ||
      p.clanTag ||
      (typeof p.alliance === 'string' ? p.alliance : (p.alliance?.name || p.alliance?.shortName || p.alliance?.tag));
    if (direct && String(direct).trim()) return String(direct).trim();
    if (p.allianceID != null && alliancesMap[p.allianceID]) {
      const a = alliancesMap[p.allianceID];
      const n = a?.name || a?.shortName || a?.tag;
      if (n) return String(n).trim();
    }
    if (p.userName) {
      const m = String(p.userName).match(/^\s*[\[\(\{]([^\]\)\}]{2,14})[\]\)\}]\s*/);
      if (m && m[1]) return m[1].trim();
    }
    return null;
  };

  const RES_NAMES = ['grain', 'fish', 'iron', 'lumber', 'coal', 'oil', 'gas'];
  const extractBytroResource = (loc) => {
    if (!loc || typeof loc !== 'object') return { resource: null, doubleResource: false };
    // 1) Campo numérico direto: r, rt, resourceType, resourceProductionType
    const directId = loc.r ?? loc.rt ?? loc.resourceType ?? loc.resourceProductionType;
    if (typeof directId === 'number' && directId >= 0 && directId < 7) {
      return {
        resource: RES_NAMES[directId],
        doubleResource: Boolean((typeof loc.rp === 'number' && loc.rp > 1) || loc.doubleResource || loc.dr),
      };
    }
    // 2) Mapa de produção por recurso: rps / resourceProductions / rp (ex: { "2": 3000, "20": 500 })
    const mapCand = loc.rps ?? loc.resourceProductions ?? (loc.rp && typeof loc.rp === 'object' ? loc.rp : null);
    if (mapCand && typeof mapCand === 'object') {
      const entries = Array.isArray(mapCand) && mapCand.length === 2 && typeof mapCand[1] === 'object'
        ? Object.entries(mapCand[1])
        : Object.entries(mapCand);
      let bestId = null;
      let bestVal = 0;
      for (const [k, v] of entries) {
        const id = Number(k);
        const val = Number(v);
        if (Number.isFinite(id) && id >= 0 && id < 7 && val > bestVal) {
          bestId = id;
          bestVal = val;
        }
      }
      if (bestId != null) {
        return {
          resource: RES_NAMES[bestId],
          doubleResource: Boolean(loc.doubleResource || loc.dr || bestVal >= 2500 || (typeof loc.rp === 'number' && loc.rp > 1)),
        };
      }
    }
    return { resource: null, doubleResource: Boolean((typeof loc.rp === 'number' && loc.rp > 1) || loc.doubleResource) };
  };

  // Agrupa províncias, moral média, coordenadas reais (loc.c), polígonos (loc.b) e espiões por província
  const provByOwner = new Map();
  const moraleSumByOwner = new Map();
  const provinceList = [];
  const spies = [];
  let totalProvinces = 0;
  let sampleLoc = null;

  for (const loc of locations) {
    if (!loc || typeof loc !== 'object') continue;
    const cls = String(loc['@c'] || '');
    if (/sea/i.test(cls) || cls === 'sp') continue;

    const owner = loc.o ?? loc.ownerID;
    if (!sampleLoc && owner != null && owner > 0) {
      const clone = {};
      for (const [k, v] of Object.entries(loc)) {
        if (k === 'b' || k === 'bt' || k === 'borders') continue;
        clone[k] = v;
      }
      sampleLoc = clone;
    }
    const morale = typeof loc.m === 'number' ? Math.round(loc.m) : typeof loc.morale === 'number' ? Math.round(loc.morale) : 70;
    const provName = loc.n || loc.name || `Província #${loc.id ?? '?'}`;
    const px = loc.c?.x ?? loc.p?.x ?? loc.x ?? null;
    const py = loc.c?.y ?? loc.p?.y ?? loc.y ?? null;
    const poly = extractBytroPoly(loc);
    const { resource, doubleResource } = extractBytroResource(loc);

    if (owner != null && owner > 0) {
      provByOwner.set(owner, (provByOwner.get(owner) || 0) + 1);
      moraleSumByOwner.set(owner, (moraleSumByOwner.get(owner) || 0) + morale);
      totalProvinces++;
    }

    const locSpies = [];
    if (Array.isArray(loc.spies) && loc.spies.length > 0) {
      for (const s of loc.spies) {
        const sp = {
          province: provName,
          ownerID: owner ?? 0,
          mission: s.mission || s.type || 'Inteligência',
          count: s.count || 1,
        };
        spies.push(sp);
        locSpies.push(sp);
      }
    }

    provinceList.push({
      id: loc.id ?? null,
      name: provName,
      ownerID: owner ?? 0,
      x: px,
      y: py,
      poly,
      morale,
      resource,
      doubleResource,
      spies: locSpies,
    });
  }

  // Espiões do bloco de espionagem (quando disponível)
  const spyListRaw = extractBytroList(spyState?.spies ?? spyState?.agents);
  for (const s of spyListRaw) {
    if (!s || typeof s !== 'object') continue;
    spies.push({
      province: s.provinceName || `Província #${s.locationID ?? s.provinceID ?? '?'}`,
      ownerID: s.targetPlayerID ?? 0,
      mission: s.missionName || s.mission || 'Espionagem',
      count: 1,
    });
  }

  const teamNameById = new Map();
  for (const [tid, team] of Object.entries(teamsMap)) {
    if (team && typeof team === 'object' && team.name) {
      teamNameById.set(Number(tid), team.name);
    }
  }

  // Nações / Jogadores / Clãs (exclui observador playerID <= 0)
  const clanCount = new Map();
  const nations = [];
  const nationById = new Map();

  for (const [key, p] of Object.entries(playersMap)) {
    if (!p || typeof p !== 'object' || !p.nationName) continue;
    const pid = Number(p.playerID ?? key);
    if (!Number.isFinite(pid) || pid <= 0) continue;

    const provs = provByOwner.get(pid) ?? p.provinces ?? 0;
    const avgMorale =
      provs > 0 && moraleSumByOwner.has(pid)
        ? Math.round(moraleSumByOwner.get(pid) / provs)
        : p.averageNationalMorale ?? p.averageMorale ?? 70;

    const isHuman = Boolean(p.userName && !p.computerPlayer && !p.defeated);
    const clanName = extractClanName(p);
    if (clanName) {
      clanCount.set(clanName, (clanCount.get(clanName) || 0) + 1);
    }

    const rEntry = rankingEntries[pid] || rankingEntries[String(pid)] || {};
    const score = Number(p.vps ?? p.points ?? rEntry.points ?? provs * 10);
    const econScore = Number(
      p.economicScore ?? rEntry.economicScore ?? rEntry.economy ?? Math.round(provs * avgMorale * 1.4)
    );
    const kills = Number(p.kills ?? rEntry.kills ?? 0);
    const deaths = Number(p.deaths ?? rEntry.deaths ?? 0);
    const kda = kills === 0 && deaths === 0 ? 0 : Number((kills / Math.max(1, deaths)).toFixed(2));
    const army = Number(p.armyStrength ?? rEntry.armyStrength ?? provs * 10);

    const nationObj = {
      playerID: pid,
      siteUserID: p.siteUserID ?? null,
      name: p.nationName,
      playerName: p.userName || (p.computerPlayer ? 'IA' : 'Inativo'),
      clan: clanName || 'Sem Clã',
      coalition: teamNameById.get(Number(p.teamID)) || 'Sem Coligação',
      type: isHuman ? 'Jogável' : 'IA',
      defeated: Boolean(p.defeated),
      provinces: provs,
      pct: totalProvinces > 0 ? Number(((provs / totalProvinces) * 100).toFixed(2)) : 0,
      score,
      econScore,
      army,
      kills,
      deaths,
      kda,
      threat: Math.round(army + kda * 50),
      avgMorale: Math.round(avgMorale),
      teamID: p.teamID ?? null,
      labelX: p.nationLabelCoord?.x ?? null,
      labelY: p.nationLabelCoord?.y ?? null,
    };
    nations.push(nationObj);
    nationById.set(pid, nationObj);
  }

  const enrichedProvinces = provinceList
    .filter((p) => p.ownerID > 0 || p.x != null || p.poly)
    .map((p) => {
      const owner = nationById.get(p.ownerID);
      return {
        ...p,
        ownerName: owner?.name || 'Neutro',
      };
    });

  const top10 = [...nations]
    .sort((a, b) => b.score - a.score || b.provinces - a.provinces)
    .slice(0, 10);

  const clans = Array.from(clanCount.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  const coalitions = Object.entries(teamsMap)
    .filter(([, t]) => t && typeof t === 'object' && t.name)
    .map(([tid, t]) => ({
      teamID: Number(tid),
      name: t.name,
      members: nations.filter((n) => n.teamID === Number(tid)).map((n) => `${n.name} (${n.playerName})`),
    }));

  const mapID =
    mapState?.map?.mapID ??
    mapState?.mapID ??
    gameInfo?.mapID ??
    raw?.mapID ??
    null;

  return {
    ok: true,
    gameId: Number(gameId),
    mapID: mapID != null ? String(mapID) : null,
    shardHost: host,
    fetchedAt: new Date().toISOString(),
    day: gameInfo.dayOfGame ?? gameInfo.day ?? null,
    scenarioID: gameInfo.scenarioID ?? null,
    totalProvinces,
    coalitionsCount: coalitions.length,
    coalitions,
    clans,
    top10,
    nations: nations.sort((a, b) => b.provinces - a.provinces),
    provinces: enrichedProvinces,
    spies,
    _debugSampleLoc: sampleLoc,
  };
}

async function handleStaticMapApi(request, mapId, url) {
  const safeId = String(mapId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) {
    return new Response(JSON.stringify({ ok: false, error: 'mapID inválido.' }), {
      status: 400,
      headers: CORS_HEADERS,
    });
  }

  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: 'GET' });
  const cached = await cache.match(cacheKey);
  if (cached) {
    const h = new Headers(cached.headers);
    h.set('X-Bunker-Cache', 'HIT');
    return new Response(cached.body, { status: cached.status, headers: h });
  }

  // Fonte oficial do Supremacy 1914: static.supremacy1914.com/fileadmin/mapjson/live/<mapID>@high.json
  const baseId = safeId.includes('_') ? safeId.split('_')[0] : '';
  const idVariants = baseId && baseId !== safeId ? [safeId, baseId] : [safeId];
  const staticUrls = [];
  for (const id of idVariants) {
    staticUrls.push(
      `https://static.supremacy1914.com/fileadmin/mapjson/live/${id}@high.json`,
      `https://static.supremacy1914.com/fileadmin/mapjson/live/${id}@low.json`,
      `https://static.supremacy1914.com/fileadmin/mapjson/live/${id}.json`,
      `https://static1.bytro.com/fileadmin/mapjson/live/${id}@high.json`,
      `https://static1.bytro.com/fileadmin/mapjson/live/${id}.json`
    );
  }

  let rawMap = null;
  let matchedUrl = null;
  const attempts = await Promise.all(
    staticUrls.map(async (u) => {
      try {
        const res = await fetch(u, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          },
        });
        if (res.ok) {
          const json = await res.json();
          const root = json?.result?.map || json?.result || json?.map || json;
          if (root && root.locations) {
            return { ok: true, url: u, status: res.status, json: root };
          }
        }
        return { ok: false, url: u, status: res.status };
      } catch (e) {
        return { ok: false, url: u, status: 0 };
      }
    })
  );

  const hit = attempts.find((a) => a.ok);
  if (hit) {
    rawMap = hit.json;
    matchedUrl = hit.url;
  }

  if (!rawMap) {
    const lastStatus = attempts.find((a) => a.status > 0)?.status || 404;
    return new Response(
      JSON.stringify({
        ok: false,
        mapID: safeId,
        error: `Mapa estático ${safeId} não encontrado na CDN da Bytro (HTTP ${lastStatus}).`,
        tried: attempts.map((a) => `${a.status} ${a.url}`),
      }),
      { status: 502, headers: CORS_HEADERS }
    );
  }

  const RES_NAMES = ['grain', 'fish', 'iron', 'lumber', 'coal', 'oil', 'gas'];
  const locs = extractBytroList(rawMap?.locations);
  const provinces = [];
  const landProvinceIds = new Set();
  for (const loc of locs) {
    if (!loc || typeof loc !== 'object') continue;
    // Ignora províncias marítimas (UltSeaProvince / sp)
    const cls = String(loc['@c'] || '');
    if (/sea/i.test(cls) || cls === 'sp') continue;
    const poly = extractBytroPoly(loc);
    if (!poly || poly.length < 3) continue;
    const cx = loc.c?.x ?? loc.p?.x ?? poly[0][0];
    const cy = loc.c?.y ?? loc.p?.y ?? poly[0][1];
    const rId = loc.r ?? loc.rt ?? loc.resourceType ?? loc.resourceProductionType;
    const resource = typeof rId === 'number' && rId >= 0 && rId < 7 ? RES_NAMES[rId] : null;
    const doubleResource = Boolean((typeof loc.rp === 'number' && loc.rp > 1) || loc.doubleResource || loc.dr);
    landProvinceIds.add(Number(loc.id));
    provinces.push({
      id: loc.id,
      name: loc.n || `Província #${loc.id}`,
      cx,
      cy,
      poly,
      resource,
      doubleResource,
    });
  }

  const connections = decodeBytroConnectionsB64(rawMap?.connections, landProvinceIds);

  const payload = {
    ok: true,
    mapID: safeId,
    sourceUrl: matchedUrl,
    width: rawMap.width || null,
    height: rawMap.height || null,
    provinceCount: provinces.length,
    provinces,
    connections,
  };

  const response = new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': 'public, max-age=86400', // 24 horas de cache no Edge!
      'X-Bunker-Cache': 'MISS',
    },
  });
  await cache.put(cacheKey, response.clone());
  return response;
}

async function sha1Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function extractAllianceFromUserResult(u) {
  if (!u || typeof u !== 'object') return null;
  const al = u.alliance || u.allianceMemberShip?.alliance || u.allianceMembership?.alliance;
  if (typeof al === 'string' && al.trim()) return al.trim();
  if (al && typeof al === 'object') {
    const ap = (al.properties && typeof al.properties === 'object') ? al.properties : al;
    const tag = ap.tag || ap.shortName || ap.acronym || al.tag || al.shortName || '';
    const name = ap.name || ap.allianceName || al.name || al.allianceName || '';
    if (tag && name && !String(name).includes(String(tag))) return `[${String(tag).trim()}] ${String(name).trim()}`;
    if (name) return String(name).trim();
    if (tag) return String(tag).trim();
  }
  const direct =
    u.allianceName ||
    u.allianceShortName ||
    u.allianceTag ||
    u.allianceMemberShip?.allianceName ||
    u.allianceMembership?.allianceName;
  return direct && String(direct).trim() ? String(direct).trim() : null;
}

async function fetchBytroClansBySiteUserIds(siteUserIds) {
  const uniqueIds = [...new Set(siteUserIds.filter((id) => Number(id) > 0).map(Number))].slice(0, 35);
  const map = new Map();
  if (uniqueIds.length === 0) return map;

  // Consulta via Web API pública ("open") da Bytro com sintaxe PHP properties[]=...
  const results = await Promise.allSettled(
    uniqueIds.map(async (uid) => {
      const encodedParams = `userID=${uid}&properties[]=username&properties[]=alliance`;
      const action = 'getUserDetailsFirefly';
      const keycode = 'open';
      const hash = await sha1Hex(keycode + action + encodedParams);
      const b64 = btoa(encodedParams);
      const apiUrl = `https://www.supremacy1914.com/index.php?eID=api&key=${keycode}&action=${action}&hash=${hash}&outputFormat=json&apiVersion=20141208&L=5`;
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0 Safari/537.36',
        },
        body: `data=${encodeURIComponent(b64)}`,
      });
      if (!res.ok) return null;
      const json = await res.json();
      if (json?.resultCode !== 0 || !json?.result) return null;
      const clan = extractAllianceFromUserResult(json.result);
      return clan ? [uid, clan] : null;
    })
  );

  for (const r of results) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      map.set(r.value[0], r.value[1]);
    }
  }
  return map;
}

async function handleGameApi(request, gameId, url, env) {
  const bypassCache = url.searchParams.get('fresh') === '1';
  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: 'GET' });

  // 1) Verifica cache Edge da Cloudflare (10 min) — economiza cota e evita rate limit
  if (!bypassCache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const hitHeaders = new Headers(cached.headers);
      hitHeaders.set('X-Bunker-Cache', 'HIT');
      return new Response(cached.body, { status: cached.status, headers: hitHeaders });
    }
  }

  const opts = {
    host: url.searchParams.get('host') || '',
    userAuth: url.searchParams.get('userAuth') || '',
    siteUserID: url.searchParams.get('siteUserID') || '',
  };

  try {
    // 1) Tenta 1 requisição consolidada (sem stateType -> estado completo) para economizar subrequests
    const fullRes = await queryBytro(gameId, null, env, opts);
    let normalized = normalizeFullState(gameId, fullRes.host, fullRes.result);

    // 2) Fallback de modo Observador: alguns shards restringem a consulta consolidada p/ playerID=0,
    // mas respondem normalmente aos stateTypes individuais (12=jogo, 1=jogadores, 2=ranking/coligações, 3=mapa, 25=coligações)
    if (!normalized.mapID || normalized.nations.length === 0 || normalized.provinces.length === 0) {
      const shardOpts = { ...opts, host: fullRes.host };
      const [s12, s1, s2, s3, s25] = await Promise.allSettled([
        queryBytro(gameId, 12, env, shardOpts),
        queryBytro(gameId, 1, env, shardOpts),
        queryBytro(gameId, 2, env, shardOpts),
        queryBytro(gameId, 3, env, shardOpts),
        queryBytro(gameId, 25, env, shardOpts),
      ]);
      const mergedStates = {
        ...(fullRes.result?.states || {}),
        ...(s12.status === 'fulfilled' && s12.value?.result ? { '12': s12.value.result } : {}),
        ...(s1.status === 'fulfilled' && s1.value?.result ? { '1': s1.value.result } : {}),
        ...(s2.status === 'fulfilled' && s2.value?.result ? { '2': s2.value.result } : {}),
        ...(s3.status === 'fulfilled' && s3.value?.result ? { '3': s3.value.result } : {}),
        ...(s25.status === 'fulfilled' && s25.value?.result ? { '25': s25.value.result } : {}),
      };
      normalized = normalizeFullState(gameId, fullRes.host, { states: mergedStates });
    }

    // 3) Enriquece clãs globais (mesmo 1+ jogador) via siteUserID usando a Web API da Bytro
    const missingClanIds = normalized.nations
      .filter((n) => (!n.clan || n.clan === 'Sem Clã') && Number(n.siteUserID) > 0)
      .map((n) => Number(n.siteUserID));
    if (missingClanIds.length > 0) {
      const clanByUid = await fetchBytroClansBySiteUserIds(missingClanIds);
      if (clanByUid.size > 0) {
        const clanCounts = new Map();
        const clanByPid = new Map();
        for (const n of normalized.nations) {
          const found = clanByUid.get(Number(n.siteUserID));
          if (found) n.clan = found;
          if (n.clan && n.clan !== 'Sem Clã') {
            clanCounts.set(n.clan, (clanCounts.get(n.clan) || 0) + 1);
            clanByPid.set(n.playerID, n.clan);
          }
        }
        for (const pr of normalized.provinces) {
          if (clanByPid.has(pr.ownerID)) pr.clan = clanByPid.get(pr.ownerID);
        }
        normalized.clans = Array.from(clanCounts.entries())
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count);
      }
    }

    const response = new Response(JSON.stringify(normalized), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
        'X-Bunker-Cache': 'MISS',
      },
    });

    // Salva no cache Edge da Cloudflare
    await cache.put(cacheKey, response.clone());
    return response;
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, gameId: Number(gameId), error: err.message }),
      { status: 502, headers: CORS_HEADERS }
    );
  }
}

async function handleDebugClanApi(uid) {
  const numId = Number(uid);
  if (!numId) {
    return new Response(JSON.stringify({ ok: false, error: 'uid inválido' }), { status: 400, headers: CORS_HEADERS });
  }
  const tests = [
    { action: 'getUserDetailsFirefly', params: `userID=${numId}&properties[]=username&properties[]=alliance` },
    { action: 'getUserDetailsFirefly', params: `userID=${numId}&properties=["username","alliance"]` },
    { action: 'getUserDetailsFirefly', params: `userID=${numId}&properties=username,alliance` },
    { action: 'getUserDetailsFirefly', params: `userID=${numId}&userProperties=username,alliance` },
    { action: 'getUserDetails', params: `userID=${numId}&properties[]=username&properties[]=alliance` },
    { action: 'getUserDetails', params: `userID=${numId}` },
  ];
  const out = await Promise.all(
    tests.map(async (t) => {
      try {
        const keycode = 'open';
        const hash = await sha1Hex(keycode + t.action + t.params);
        const b64 = btoa(t.params);
        const apiUrl = `https://www.supremacy1914.com/index.php?eID=api&key=${keycode}&action=${t.action}&hash=${hash}&outputFormat=json&apiVersion=20141208&L=5`;
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0 Safari/537.36',
          },
          body: `data=${encodeURIComponent(b64)}`,
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return {
          action: t.action,
          params: t.params,
          httpStatus: res.status,
          resultCode: json?.resultCode,
          resultMessage: json?.resultMessage,
          extractedClan: json?.result ? extractAllianceFromUserResult(json.result) : null,
          resultKeys: json?.result && typeof json.result === 'object' ? Object.keys(json.result) : null,
          snippet: json ? undefined : text.slice(0, 150),
        };
      } catch (e) {
        return { action: t.action, params: t.params, error: e.message };
      }
    })
  );
  return new Response(JSON.stringify({ ok: true, uid: numId, tests: out }, null, 2), { status: 200, headers: CORS_HEADERS });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      const matchGame = url.pathname.match(/^\/api\/game\/(\d+)$/);
      if (matchGame) {
        return handleGameApi(request, matchGame[1], url, env);
      }
      const matchMap = url.pathname.match(/^\/api\/map\/([a-zA-Z0-9_-]+)$/);
      if (matchMap) {
        return handleStaticMapApi(request, matchMap[1], url);
      }
      const matchDebugClan = url.pathname.match(/^\/api\/debug\/clan\/(\d+)$/);
      if (matchDebugClan) {
        return handleDebugClanApi(matchDebugClan[1]);
      }
      return new Response(
        JSON.stringify({ ok: false, usage: 'GET /api/game/<gameId> ou GET /api/map/<mapId>' }),
        { status: 404, headers: CORS_HEADERS }
      );
    }

    if (env?.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Assets binding not configured', { status: 500 });
  },
};
