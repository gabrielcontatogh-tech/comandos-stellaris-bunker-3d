/**
 * Cloudflare Pages Function — GET /api/game/:id
 * Publicado automaticamente junto com o site no Cloudflare Pages.
 *
 * Variável de ambiente opcional no painel do Cloudflare Pages:
 *   BYTRO_USER_AUTH (caso a Bytro exija um hash de sessão atualizado)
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

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequestGet(context) {
  const gameId = String(context.params.id || '').replace(/\D/g, '');
  if (!gameId) {
    return new Response(
      JSON.stringify({ ok: false, error: 'ID da partida inválido.' }),
      { status: 400, headers: CORS_HEADERS }
    );
  }

  try {
    const gameRes = await queryBytro(gameId, 12, context.env);
    const [playersRes, coalitionsRes, mapRes] = await Promise.allSettled([
      queryBytro(gameId, 1, context.env, gameRes.host),
      queryBytro(gameId, 2, context.env, gameRes.host),
      queryBytro(gameId, 3, context.env, gameRes.host),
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
