// Wrapper para chamadas à API do Mercado Pago usando o SDK oficial (v3.0.0)
const {
  MercadoPagoConfig,
  Preference,
  Payment,
  PreApproval,
  PreApprovalPlan,
  AuthorizedPayment,
} = require('mercadopago');

// Configura o SDK com o token e timeout de 15s
const client = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN,
  options: { timeout: 15000 },
});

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
  const preference = new Preference(client);

  const response = await preference.create({
    body: {
      items: [
        {
          id: plano,
          title: 'Faz e Conta — Box Experiência',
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
    },
  });

  return response;
}

// ── Tokenizar cartão (Checkout Bricks faz isso no frontend) ───────────────
// O frontend envia o cardToken já pronto. Esta função é só referência.

// ── Criar assinatura automática (men / anu) ────────────────────────────────
async function criarAssinatura({ plano, total, payerEmail, cardToken, base, cupom, desconto }) {
  const nomePlano = plano === 'men' ? 'Box Mensal' : 'Box Anual';

  // Cria a assinatura diretamente com o valor final já calculado pelo backend
  // (sem vincular a um PreapprovalPlan, para garantir que cupons e extras
  //  sejam sempre aplicados corretamente no transaction_amount)
  const preapproval = new PreApproval(client);

  const response = await preapproval.create({
    body: {
      payer_email: payerEmail,
      card_token_id: cardToken,
      auto_recurring: {
        frequency: 1,
        frequency_type: 'months',
        transaction_amount: parseFloat(total.toFixed(2)),
        currency_id: 'BRL',
      },
      back_url: `${base}/obrigado?status=aprovado&plano=${plano}`,
      reason: `Faz e Conta — ${nomePlano}`,
      status: 'authorized',
      metadata: { plano, email_cliente: payerEmail, cupom: cupom || null, desconto },
    },
  });

  return response;
}

// ── Garante que o plano de assinatura existe no MP ─────────────────────────
// O MP exige um "plan" antes de criar assinaturas.
// Reutiliza se já existir (guardamos o ID nas env vars em runtime).
const _planCache = {};
const CACHE_TTL = 10 * 60 * 1000; // 10 minutos

async function garantirPlanoMP({ plano, total, nomePlano, base }) {
  const cached = _planCache[plano];
  if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.data;

  const preapprovalPlan = new PreApprovalPlan(client);

  const response = await preapprovalPlan.create({
    body: {
      reason: `Faz e Conta — ${nomePlano}`,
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
    },
  });

  const planData = response;
  _planCache[plano] = { data: planData, ts: Date.now() };
  return planData;
}

// ── Pagamento único via Bricks (exp) — cartão, Pix, boleto ──────────────────
async function criarPagamentoUnico({
  total,
  payerEmail,
  payerNome,
  payerCPF,
  formData,
  selectedPaymentMethod,
  plano,
  base,
  cupom,
  adultos,
  criancas,
  desconto,
}) {
  const payment = new Payment(client);

  // formData vem do Bricks e já contém token, payment_method_id, etc.
  const body = {
    ...formData,
    transaction_amount: parseFloat(total.toFixed(2)),
    description: cupom ? `Faz e Conta — Box Experiência | Cupom: ${cupom}` : 'Faz e Conta — Box Experiência',
    payer: {
      email: payerEmail,
      first_name: payerNome?.split(' ')[0] || '',
      last_name: payerNome?.split(' ').slice(1).join(' ') || '',
      identification: payerCPF ? { type: 'CPF', number: payerCPF.replace(/\D/g, '') } : undefined,
    },
    notification_url: `${base}/api/mp/webhook`,
    metadata: { plano, email_cliente: payerEmail, cupom: cupom || null, adultos, criancas, desconto },
  };

  const response = await payment.create({ body });
  return response;
}

// ── Busca detalhes de um pagamento avulso ──────────────────────────────────
async function buscarPagamento(id) {
  const payment = new Payment(client);
  const response = await payment.get({ id });
  return response;
}

// ── Busca detalhes de uma assinatura ──────────────────────────────────────
async function buscarAssinatura(id) {
  const preapproval = new PreApproval(client);
  const response = await preapproval.get({ id });
  return response;
}

// ── Busca detalhes de uma cobrança recorrente ────────────────────────────
async function buscarCobrancaRecorrente(invoiceId) {
  const authorizedPayment = new AuthorizedPayment(client);
  const response = await authorizedPayment.get({ id: invoiceId });
  return response;
}

module.exports = {
  criarPreferencia,
  criarPagamentoUnico,
  criarAssinatura,
  buscarPagamento,
  buscarAssinatura,
  buscarCobrancaRecorrente,
};
