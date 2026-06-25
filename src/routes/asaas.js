/**
 * src/routes/asaas.js
 *
 * Integração com Asaas para cobrança de cartão de crédito.
 *
 * SETUP:
 *   1. Adicione no .env:
 *        ASAAS_API_KEY=sua_chave_aqui        ← começa com $aact_ (sandbox) ou $aasp_ (prod)
 *        ASAAS_ENV=sandbox                   ← ou 'production'
 *   2. Instale axios se ainda não tiver: npm install axios
 *   3. Registre a rota no server.js:
 *        const asaasRoutes = require('./routes/asaas');
 *        app.use(asaasRoutes);
 *
 * DOCUMENTAÇÃO ASAAS:
 *   https://docs.asaas.com/reference/criar-nova-cobranca
 */

const express = require('express');
const router  = express.Router();
const axios   = require('axios');
const notion  = require('../notion');

// ── Config ────────────────────────────────────────────────────────────────
const ASAAS_KEY = process.env.ASAAS_API_KEY || '';
const ASAAS_ENV = process.env.ASAAS_ENV || 'sandbox';
const ASAAS_BASE =
  ASAAS_ENV === 'production'
    ? 'https://api.asaas.com/v3'
    : 'https://sandbox.asaas.com/api/v3';

const asaas = axios.create({
  baseURL: ASAAS_BASE,
  headers: {
    'access_token': ASAAS_KEY,
    'Content-Type': 'application/json',
  },
  timeout: 30_000,
});

// ── Helper: buscar ou criar cliente no Asaas ──────────────────────────────
async function buscarOuCriarCliente({ nome, email, cpf }) {
  // Tenta buscar por e-mail
  const busca = await asaas.get('/customers', { params: { email, limit: 1 } });
  if (busca.data?.data?.length > 0) return busca.data.data[0].id;

  // Cria novo cliente
  const criacao = await asaas.post('/customers', {
    name:            nome,
    email:           email,
    cpfCnpj:         cpf,
    notificationDisabled: false,
  });
  return criacao.data.id;
}

// ── POST /api/asaas/cobrar ────────────────────────────────────────────────
router.post('/api/asaas/cobrar', async (req, res) => {
  if (!ASAAS_KEY) {
    return res.status(500).json({ error: 'ASAAS_API_KEY não configurada no servidor.' });
  }

  const { assinanteId, plano, cupom, valor, cartao, titular } = req.body;
  const nome  = req.body.nome  || cartao?.nome || 'Cliente';
  const email = req.body.email || `${titular?.cpf?.replace(/\D/g,'')}@checkout.fazeconta.com.br`;

  // Validação básica
  if (!valor || !cartao?.numero || !cartao?.cvv || !titular?.cpf) {
    return res.status(400).json({ error: 'Dados incompletos.' });
  }

  try {
    // 1) Buscar ou criar cliente no Asaas
    const customerId = await buscarOuCriarCliente({
      nome,
      email,
      cpf: titular.cpf,
    });

    // 2) Criar cobrança de cartão
    // O Asaas usa tokenização: primeiro criamos o token do cartão
    const tokenRes = await asaas.post('/creditCard/tokenize', {
      customer:       customerId,
      creditCard: {
        holderName:   cartao.nome,
        number:       cartao.numero,
        expiryMonth:  cartao.validade.split('/')[0],        // MM
        expiryYear:   cartao.validade.split('/')[1],        // YYYY
        ccv:          cartao.cvv,
      },
      creditCardHolderInfo: {
        name:         nome,
        email:        email,
        cpfCnpj:      titular.cpf,
        phone:        titular.fone || '',
        mobilePhone:  titular.fone || '',
        postalCode:   titular.cep,
        addressNumber: titular.numero,
      },
    });

    const creditCardToken = tokenRes.data.creditCardToken;

    // 3) Criar assinatura recorrente
    const hoje = new Date();
    const vencimento = new Date(hoje);
    vencimento.setDate(vencimento.getDate() + 1); // vence amanhã (Asaas exige data futura)
    const dataVenc = vencimento.toISOString().split('T')[0]; // YYYY-MM-DD

    const cobrancaRes = await asaas.post('/subscriptions', {
      customer:       customerId,
      billingType:    'CREDIT_CARD',
      value:          parseFloat(valor),
      nextDueDate:    dataVenc,
      cycle:          'MONTHLY',
      description:    `Assinatura Faz & Conta — Plano ${plano || 'Mensal'}`,
      externalReference: assinanteId || '',
      creditCardToken,
    });

    const assinatura = cobrancaRes.data;

    // 4) Atualizar Notion com ID da assinatura Asaas
    if (assinanteId) {
      try {
        await notion.upsertAssinante({
          id_assinatura_mp: assinatura.id,  // reutilizando campo — renomear no futuro se quiser
          email,
          nome,
          plano,
          status: 'ativo',
        });
      } catch (e) {
        console.warn('Notion update falhou (não crítico):', e.message);
      }
    }

    // 5) Criar pagamento no Notion
    try {
      await notion.criarPagamento({
        idMP:               assinatura.id,
        emailCliente:       email,
        valor:              parseFloat(valor),
        status:             'paid',
        plano:              plano || 'men',
        cupom:              cupom || '',
        external_reference: assinanteId || '',
      });
    } catch (e) {
      console.warn('Pagamento Notion falhou (não crítico):', e.message);
    }

    return res.json({ ok: true, assinaturaId: assinatura.id });

  } catch (err) {
    // Tratamento de erros da API do Asaas
    const asaasError = err.response?.data;
    console.error('Asaas error:', JSON.stringify(asaasError || err.message));

    // Mensagens amigáveis para erros comuns
    const mensagens = {
      'invalid_action':       'Dados do cartão inválidos.',
      'invalid_creditcard':   'Cartão inválido. Verifique os dados.',
      'creditcard_expired':   'Cartão vencido.',
      'insufficient_funds':   'Saldo insuficiente.',
      'creditcard_declined':  'Cartão recusado pela operadora.',
    };

    const codigo = asaasError?.errors?.[0]?.code || '';
    const msg = mensagens[codigo] || asaasError?.errors?.[0]?.description || 'Pagamento recusado. Tente novamente.';

    return res.status(402).json({ error: msg, codigo, raw: asaasError });
  }
});

// ── POST /api/asaas/webhook ───────────────────────────────────────────────
// Recebe notificações do Asaas (pagamento confirmado, falha, cancelamento)
router.post('/api/asaas/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const evento = JSON.parse(req.body);
    const { event, payment, subscription } = evento;

    console.log('Asaas webhook:', event, subscription?.id || payment?.id);

    // Eventos relevantes — expandir conforme necessidade
    if (event === 'PAYMENT_CONFIRMED' || event === 'PAYMENT_RECEIVED') {
      // Atualizar status no Notion via external_reference (= assinanteId)
      if (payment?.externalReference) {
        await notion.criarPagamento({
          idMP:               payment.id,
          emailCliente:       payment.customer || '',
          valor:              payment.value,
          status:             'paid',
          plano:              'men',
          cupom:              '',
          external_reference: payment.externalReference,
        });
      }
    }

    if (event === 'PAYMENT_OVERDUE' || event === 'PAYMENT_DECLINED') {
      console.warn('Pagamento vencido/recusado:', payment?.id);
      // TODO: notificar equipe via WhatsApp/e-mail
    }

    res.json({ ok: true });
  } catch (e) {
    console.error('Webhook Asaas:', e.message);
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;
