/**
 * Cloudflare Worker com Static Assets — Bunker 3D + Proxy Bytro
 * - GET /api/game/:id?host=xgsXXX.c.bytro.com  -> Consulta dados públicos da partida na Bytro
 * - Qualquer outra rota                        -> Serve os arquivos estáticos em ./public (index.html)
 *
 * Variáveis/Secrets opcionais no Cloudflare Workers (Settings -> Variables and Secrets):
 *   BYTRO_DEFAULT_HOST   (ex: xgs105.c.bytro.com)
 *   BYTRO_USER_AUTH      (hash userAuth da sessão Bytro)
 *   BYTRO_SITE_USER_ID   (siteUserID numérico da conta espectadora)
 */

const FALLBACK_HOSTS = [
  'xgs200.c.bytro.com',
  'xgs150.c.bytro.com',
  'xgs100.c.bytro.com',
  'xgs50.c.bytro.com',
  'xgs10.c.bytro.com',
];
const DEFAULT_USER_AUTH = '787925a25d0c072c3eaff5c1eff52829475fd506';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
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
  // Detecta Cloudflare Error 1016 (Origin DNS error — servidor xgs antigo/inexistente)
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
        playerID: 0,
        stateType: Number(stateType),
        tstamp: Math.floor(Date.now() / 1000),
        userAuth: opts.userAuth || env?.BYTRO_USER_AUTH || DEFAULT_USER_AUTH,
      };
      if (opts.siteUserID || env?.BYTRO_SITE_USER_ID) {
        payload.siteUserID = Number(opts.siteUserID || env.BYTRO_SITE_USER_ID);
      }

      const resp = await postToBytroHost(host, payload);
      if (!resp.ok) {
        lastError = resp.isDnsError
          ? `Host ${host} offline/inexistente (DNS 1016)`
          : `Host ${host} retornou HTTP ${resp.status}: ${resp.snippet}`;
        break; // tenta próximo host da lista
      }

      const result = resp.json?.result;
      if (result?.['@c'] === 'ultshared.rpc.UltSwitchServerException') {
        if (result.newHostName) {
          host = result.newHostName;
          continue; // redireciona para o servidor real da partida!
        }
        throw new Error(`Partida #${gameId} não encontrada no servidor ${host}.`);
      }

      return { host, result };
    }
  }

  throw new Error(
    `${lastError}. Informe o servidor real da partida (ex: xgsXXX.c.bytro.com visto na aba Network do Supremacy 1914) no campo "Servidor Bytro".`
  );
}

async function handleGameApi(gameId, url, env) {
  const opts = {
    host: url.searchParams.get('host') || '',
    userAuth: url.searchParams.get('userAuth') || '',
    siteUserID: url.searchParams.get('siteUserID') || '',
  };

  try {
    const gameRes = await queryBytro(gameId, 12, env, opts);
    const pinnedOpts = { ...opts, host: gameRes.host };
    const [playersRes, coalitionsRes, mapRes] = await Promise.allSettled([
      queryBytro(gameId, 1, env, pinnedOpts),
      queryBytro(gameId, 2, env, pinnedOpts),
      queryBytro(gameId, 3, env, pinnedOpts),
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
        return handleGameApi(match[1], url, env);
      }
      return new Response(
        JSON.stringify({ ok: false, usage: 'GET /api/game/<gameId>?host=xgsXXX.c.bytro.com' }),
        { status: 404, headers: CORS_HEADERS }
      );
    }

    if (env?.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Assets binding not configured', { status: 500 });
  },
};
