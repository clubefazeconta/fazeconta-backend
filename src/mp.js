// Wrapper para chamadas diretas à API do Mercado Pago
// Usa fetch nativo (Node 18+) — sem dependência extra

const MP_TOKEN = () => process.env.MP_ACCESS_TOKEN;

async function mpPost(path, body) {
  const res = await fetch(`https://api.mercadopago.com${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${MP_TOKEN()}`,
      'Content-Type': 'application/json',
      'X-Idempotency-Key': `${Date.now()}-${Math.random()}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `MP erro ${res.status}`);
  return data;
}

async function mpGet(path) {
  const res = await fetch(`https://api.mercadopago.com${path}`, {
    headers: { Authorization: `Bearer ${MP_TOKEN()}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `MP erro ${res.status}`);
  return data;
}

// ── Checkout Pro (Box Experiência — pagamento único) ───────────────────────
async function criarPreferencia({
  total,
  payerEmail,
  plano,
  base,
  cupom,
  adultos,
  criancas,
  desconto,
}) {
  return mpPost('/checkout/preferences', {
    items: [
      {
        id: plano,
        title: 'Faz&Conta — Box Experiência',
        quantity: 1,
        unit_price: parseFloat(total.toFixed(2)),
        currency_id: 'BRL',
      },
    ],
    payer: { email: payerEmail },
    back_urls: {
      success: `${base}/obrigado?status=aprovado&plano=${plano}`,
      failure: `${base}/carrinho?status=falha&plano=${plano}`,
      pending: `${base}/obrigado?status=pendente&plano=${plano}`,
    },
    auto_return: 'approved',
    notification_url: `${base}/api/mp/webhook`,
    statement_descriptor: 'FAZ E CONTA',
    metadata: {
      plano,
      email_cliente: payerEmail,
      cupom: cupom || null,
      adultos,
      criancas,
      desconto,
    },
  });
}

// ── Tokenizar cartão (Checkout Bricks faz isso no frontend) ───────────────
// O frontend envia o cardToken já pronto. Esta função é só referência.

// ── Criar assinatura automática (men / anu) ────────────────────────────────
async function criarAssinatura({
  plano,
  total,
  payerEmail,
  _payerNome,
  _payerCPF,
  cardToken,
  base,
  cupom,
  desconto,
}) {
  const nomePlano = plano === 'men' ? 'Box Mensal' : 'Box Anual';

  // 1. Garante que o plano de assinatura existe no MP
  const planMP = await garantirPlanoMP({ plano, total, nomePlano, base });

  // 2. Cria a assinatura vinculando o cartão do cliente
  const assinatura = await mpPost('/preapproval', {
    preapproval_plan_id: planMP.id,
    payer_email: payerEmail,
    card_token_id: cardToken,
    auto_recurring: {
      frequency: 1,
      frequency_type: 'months',
      transaction_amount: parseFloat(total.toFixed(2)),
      currency_id: 'BRL',
    },
    back_url: `${base}/obrigado?status=aprovado&plano=${plano}`,
    reason: `Faz&Conta — ${nomePlano}`,
    status: 'authorized',
    metadata: { plano, email_cliente: payerEmail, cupom: cupom || null, desconto },
  });

  return assinatura;
}

// ── Garante que o plano de assinatura existe no MP ─────────────────────────
// O MP exige um "plan" antes de criar assinaturas.
// Reutiliza se já existir (guardamos o ID nas env vars em runtime).
const _planCache = {};
const CACHE_TTL = 30 * 60 * 1000; // 30 minutos

async function garantirPlanoMP({ plano, total, nomePlano, base }) {
  const cached = _planCache[plano];
  if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.data;

  const planData = await mpPost('/preapproval_plan', {
    reason: `Faz&Conta — ${nomePlano}`,
    auto_recurring: {
      frequency: 1,
      frequency_type: 'months',
      transaction_amount: parseFloat(total.toFixed(2)),
      currency_id: 'BRL',
    },
    back_url: `${base}/obrigado?status=aprovado&plano=${plano}`,
    payment_methods_allowed: {
      payment_types: [{ id: 'credit_card' }],
    },
  });

  _planCache[plano] = { data: planData, ts: Date.now() };
  return planData;
}

// ── Busca detalhes de um pagamento avulso ──────────────────────────────────
async function buscarPagamento(id) {
  return mpGet(`/v1/payments/${id}`);
}

// ── Busca detalhes de uma assinatura ──────────────────────────────────────
async function buscarAssinatura(id) {
  return mpGet(`/preapproval/${id}`);
}

// ── Busca detalhes de uma cobrança recorrente ────────────────────────────
async function buscarCobrancaRecorrente(invoiceId) {
  return mpGet(`/authorized_payments/${invoiceId}`);
}

module.exports = {
  criarPreferencia,
  criarAssinatura,
  buscarPagamento,
  buscarAssinatura,
  buscarCobrancaRecorrente,
};
