// Intermediário com cache para as leituras PÚBLICAS do catálogo.
//
// Sem ele, cada visita ao catálogo faz 2–3 consultas direto ao Supabase.
// Aqui a Cloudflare guarda a resposta por CACHE_SECONDS: visitas seguidas à
// mesma loja recebem a cópia e o Supabase é consultado bem menos.
//
// Regras:
// - Os arquivos do site (catalogo.html, imagens...) continuam servidos direto
//   pelos "assets"; este código só roda para caminhos que não são arquivo.
// - Só /api/catalog_settings e /api/products, só GET, só consultas no formato
//   que o catálogo usa. Usa a mesma chave pública (anon) do catalogo.html, então
//   não enxerga nada além do que o próprio navegador já enxergaria.
// - Respostas com erro não são guardadas.
// - Pedidos (gravação) e a conferência de preço ao fechar o pedido NÃO passam
//   por aqui: vão direto ao Supabase, sempre atualizados.
// - Se este intermediário falhar (ou estourar o limite gratuito de Workers),
//   o catálogo volta sozinho a consultar o Supabase direto.

const CACHE_SECONDS = 60;
const UUID = /^eq\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^eq\.[a-z0-9]+(-[a-z0-9]+)*$/;

// Formato aceito de cada consulta (o resto é recusado com 400).
function isAllowed(table, q) {
  for (const key of q.keys()) {
    if (!['user_id', 'slug', 'catalog_public', 'catalog_visible', 'name', 'select', 'order', 'limit'].includes(key)) {
      return false;
    }
  }
  if (q.getAll('select').length !== 1 || q.get('select').length > 400) return false;
  if (table === 'catalog_settings') {
    if (q.get('catalog_public') !== 'eq.true') return false;
    const byUser = q.has('user_id') && UUID.test(q.get('user_id'));
    const bySlug = q.has('slug') && SLUG.test(q.get('slug')) && q.get('slug').length <= 43;
    return byUser !== bySlug; // exatamente um dos dois
  }
  if (table === 'products') {
    if (!q.has('user_id') || !UUID.test(q.get('user_id'))) return false;
    // vitrine completa (catalog_visible) ou link de um produto (name=ilike.)
    const name = q.get('name');
    if (name !== null && (!name.startsWith('ilike.') || name.length > 300)) return false;
    return q.get('catalog_visible') === 'eq.true' || name !== null;
  }
  return false;
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function handleApi(request, env, ctx) {
  if (request.method !== 'GET') return json(405, { message: 'Método não permitido' });

  const url = new URL(request.url);
  const match = url.pathname.match(/^\/api\/(catalog_settings|products)$/);
  if (!match) return json(404, { message: 'Não encontrado' });
  const table = match[1];
  if (!isAllowed(table, url.searchParams)) return json(400, { message: 'Consulta não permitida' });

  // Chave do cache: só caminho + consulta (sem cabeçalhos do visitante).
  const cacheKey = new Request(`${url.origin}${url.pathname}${url.search}`, { method: 'GET' });
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) {
    // A cópia guardada volta com o "Browser Cache TTL" da zona (4 h); para o
    // navegador do visitante vale sempre o mesmo 1 minuto.
    const fresh = new Response(hit.body, hit);
    fresh.headers.set('Cache-Control', `public, max-age=${CACHE_SECONDS}`);
    return fresh;
  }

  const upstream = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}${url.search}`, {
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
      Accept: 'application/json',
    },
  });

  const body = await upstream.arrayBuffer();
  const ok = upstream.status === 200;
  const response = new Response(body, {
    status: upstream.status,
    headers: {
      'Content-Type': upstream.headers.get('Content-Type') || 'application/json; charset=utf-8',
      'Cache-Control': ok ? `public, max-age=${CACHE_SECONDS}` : 'no-store',
    },
  });
  if (ok) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, ctx);
      } catch (e) {
        return json(502, { message: 'Falha ao consultar o catálogo' });
      }
    }
    return env.ASSETS.fetch(request);
  },
};
