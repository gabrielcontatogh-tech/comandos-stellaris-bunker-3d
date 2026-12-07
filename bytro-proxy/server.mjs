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

/**
 * Normaliza os blocos da Bytro (stateType 1, 2, 3, 12) para o formato do Bunker 3D.
 */
function normalizeMatchData(gameId, host, states) {
  const gameInfo = states.game || {};
  const playersMap = states.players?.players || states.players || {};
  const teamsMap = states.coalitions?.teams || {};
  const locations =
    states.map?.map?.locations?.[1] ||
    states.map?.locations?.[1] ||
    states.map?.locations ||
    [];

  // Conta províncias por playerID (owner -> o)
  const provinceCountByOwner = new Map();
  let totalProvinces = 0;
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (!loc || typeof loc !== 'object') continue;
      const owner = loc.o ?? loc.ownerID;
      if (owner != null && owner > 0) {
        provinceCountByOwner.set(owner, (provinceCountByOwner.get(owner) || 0) + 1);
        totalProvinces++;
      }
    }
  }

  // Extrai lista de nações/jogadores
  const nations = [];
  for (const [key, p] of Object.entries(playersMap)) {
    if (!p || typeof p !== 'object' || !p.nationName) continue;
    const pid = Number(p.playerID ?? key);
    const provs = provinceCountByOwner.get(pid) ?? p.provinces ?? 0;
    const isHuman = Boolean(p.userName && !p.computerPlayer && !p.defeated);
    nations.push({
      playerID: pid,
      name: p.nationName,
      playerName: p.userName || (p.computerPlayer ? 'IA' : 'Inativo'),
      type: isHuman ? 'Jogável' : 'IA',
      defeated: Boolean(p.defeated),
      provinces: provs,
      pct: totalProvinces > 0 ? Number(((provs / totalProvinces) * 100).toFixed(2)) : 0,
      teamID: p.teamID ?? null,
    });
  }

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

  return {
    ok: true,
    gameId: Number(gameId),
    shardHost: host,
    fetchedAt: new Date().toISOString(),
    day: gameInfo.dayOfGame ?? gameInfo.day ?? null,
    scenarioID: gameInfo.scenarioID ?? null,
    timeScale: gameInfo.timeScale ?? null,
    totalProvinces,
    nations: nations.sort((a, b) => b.provinces - a.provinces),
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
    const htmlPath = path.resolve(__dirname, '..', 'supremacy_1914_war_room_3d.html');
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(htmlPath).pipe(res);
    }
    return sendJson(res, 200, {
      service: 'Bytro Supremacy 1914 Proxy',
      usage: 'GET /api/game/<gameId> ou GET /api/raw/<gameId>/<stateType>',
    });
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
