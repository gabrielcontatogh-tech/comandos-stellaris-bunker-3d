/**
 * Cloudflare Worker com Static Assets — Bunker 3D + Proxy Bytro
 * - GET /api/game/:id  -> Consulta dados públicos da partida na Bytro
 * - Qualquer outra rota -> Serve os arquivos estáticos em ./public (index.html)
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

async function handleGameApi(gameId, env) {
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
    const locations =
      mapRes.status === 'fulfilled'
        ? mapRes.value.result?.map?.locations?.[1] ||
          mapRes.value.result?.locations?.[1] ||
          []
        : [];

    const provCounts = new Map();
    let totalProvinces = 0;
    if (Array.isArray(locations)) {
      for (const loc of locations) {
        const owner = loc?.o ?? loc?.ownerID;
        if (owner != null && owner > 0) {
          provCounts.set(owner, (provCounts.get(owner) || 0) + 1);
          totalProvinces++;
        }
      }
    }

    const nations = Object.entries(playersMap)
      .filter(([, p]) => p && typeof p === 'object' && p.nationName)
      .map(([k, p]) => {
        const pid = Number(p.playerID ?? k);
        const provinces = provCounts.get(pid) ?? p.provinces ?? 0;
        return {
          playerID: pid,
          name: p.nationName,
          playerName: p.userName || (p.computerPlayer ? 'IA' : 'Inativo'),
          type: p.userName && !p.computerPlayer && !p.defeated ? 'Jogável' : 'IA',
          provinces,
          pct: totalProvinces ? Number(((provinces / totalProvinces) * 100).toFixed(2)) : 0,
          teamID: p.teamID ?? null,
        };
      })
      .sort((a, b) => b.provinces - a.provinces);

    return new Response(
      JSON.stringify({
        ok: true,
        gameId: Number(gameId),
        shardHost: gameRes.host,
        fetchedAt: new Date().toISOString(),
        day: gameRes.result?.dayOfGame ?? gameRes.result?.day ?? null,
        totalProvinces,
        nations,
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
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      const match = url.pathname.match(/^\/api\/game\/(\d+)$/);
      if (match) {
        return handleGameApi(match[1], env);
      }
      return new Response(
        JSON.stringify({ ok: false, usage: 'GET /api/game/<gameId>' }),
        { status: 404, headers: CORS_HEADERS }
      );
    }

    // Serve o site estático (public/index.html)
    if (env?.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Assets binding not configured', { status: 500 });
  },
};
