// Wrapper para chamadas à API do Mercado Pago usando o SDK oficial (v3.0.0)
const {
  MercadoPagoConfig,
  Preference,
  Payment,
  PreApproval,
  Invoice,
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
  extras,
  desconto,
}) {
  const preference = new Preference(client);

  const response = await preference.create({
    body: {
      items: [
        {
          id: plano,
          title: 'Faz e Conta — Box Experiência',
          description: 'Box temática com atividades e materiais para a família curtir junto',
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
      external_reference: `${plano}-${payerEmail}-${Date.now()}`,
      metadata: {
        plano,
        email_cliente: payerEmail,
        cupom: cupom || null,
        extras: extras || 0,
        desconto_reais: desconto,
        total_cobrado: total,
      },
    },
  });

  return response;
}

// ── Tokenizar cartão (Checkout Bricks faz isso no frontend) ───────────────
// O frontend envia o cardToken já pronto. Esta função é só referência.

// ── Criar assinatura automática (men) ────────────────────────────────
async function criarAssinatura({ plano, total, payerEmail, cardToken, base, cupom, desconto }) {
  const nomePlano = 'Box Mensal';

  console.log('[MP CRIAR ASSINATURA] Parâmetros recebidos:', {
    plano,
    total,
    totalTipo: typeof total,
    payerEmail,
    cardToken: cardToken ? 'presente' : 'ausente',
    cupom,
    desconto,
  });

  // Cria a assinatura diretamente com o valor final já calculado pelo backend
  // (sem vincular a um PreapprovalPlan, para garantir que cupons e extras
  //  sejam sempre aplicados corretamente no transaction_amount)
  const preapproval = new PreApproval(client);

  const transactionAmount = parseFloat(total.toFixed(2));
  console.log('[MP CRIAR ASSINATURA] transaction_amount calculado:', transactionAmount, 'tipo:', typeof transactionAmount);

  const response = await preapproval.create({
    body: {
      payer_email: payerEmail,
      card_token_id: cardToken,
      auto_recurring: {
        frequency: 1,
        frequency_type: 'months',
        transaction_amount: transactionAmount,
        currency_id: 'BRL',
        start_date: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      },
      back_url: `${base}/obrigado?status=pendente&plano=${plano}`,
      reason: `Faz e Conta — ${nomePlano}`,
      status: 'authorized',
      external_reference: `${plano}-${payerEmail}-${Date.now()}`,
      metadata: { plano, email_cliente: payerEmail, cupom: cupom || null, desconto, total_cobrado: total },
    },
  });

  console.log('[MP CRIAR ASSINATURA] Resposta MP:', {
    id: response.id,
    status: response.status,
    transaction_amount: response.auto_recurring?.transaction_amount,
    currency_id: response.auto_recurring?.currency_id,
  });

  return response;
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
  extras,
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
    statement_descriptor: 'FAZ E CONTA',
    notification_url: `${base}/api/mp/webhook`,
    external_reference: `${plano}-${payerEmail}-${Date.now()}`,
    metadata: { plano, email_cliente: payerEmail, cupom: cupom || null, extras: extras || 0, desconto_reais: desconto, total_cobrado: total },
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
  const invoice = new Invoice(client);
  const response = await invoice.get({ id: invoiceId });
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
