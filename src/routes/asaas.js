/**
 * src/routes/asaas.js
 *
 * Integração com Asaas — cartão de crédito + assinatura recorrente.
 *
 * SETUP:
 *   1. Adicione no .env (Railway):
 *        ASAAS_API_KEY=sua_chave_aqui   (sandbox: $aact_... / prod: $aasp_...)
 *        ASAAS_ENV=sandbox              (ou 'production')
 *   2. npm install axios  (já feito)
 *   3. Registre no src/index.js:
 *        const asaasRouter = require('./routes/asaas');
 *        app.use(asaasRouter);
 *   4. Configure webhook no painel Asaas:
 *        URL: https://www.clubefazeconta.com.br/api/asaas/webhook
 *        Eventos: PAYMENT_CONFIRMED, PAYMENT_RECEIVED, PAYMENT_OVERDUE,
 *                 PAYMENT_DECLINED, SUBSCRIPTION_DELETED
 */

const express = require('express');
const router  = express.Router();
const axios   = require('axios');
const notion  = require('../notion');

// ── Config ────────────────────────────────────────────────────────────────
const ASAAS_KEY = process.env.ASAAS_API_KEY || '';
const ASAAS_ENV = process.env.ASAAS_ENV || 'sandbox';
const ASAAS_BASE = ASAAS_ENV === 'production'
  ? 'https://api.asaas.com/v3'
  : 'https://sandbox.asaas.com/api/v3';

const asaas = axios.create({
  baseURL: ASAAS_BASE,
  headers: { 'access_token': ASAAS_KEY, 'Content-Type': 'application/json' },
  timeout: 30_000,
});

// ── Helper: buscar ou criar cliente no Asaas ──────────────────────────────
async function buscarOuCriarCliente({ nome, email, cpf, fone }) {
  const busca = await asaas.get('/customers', { params: { email, limit: 1 } });
  if (busca.data?.data?.length > 0) return busca.data.data[0].id;

  const criacao = await asaas.post('/customers', {
    name:    nome,
    email:   email,
    cpfCnpj: cpf,
    phone:   fone || '',
    mobilePhone: fone || '',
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

  if (!valor || !cartao?.numero || !cartao?.cvv || !titular?.cpf) {
    return res.status(400).json({ error: 'Dados incompletos.' });
  }

  try {
    // 1) Buscar ou criar cliente no Asaas
    const customerId = await buscarOuCriarCliente({
      nome, email, cpf: titular.cpf, fone: titular.fone,
    });

    // 2) Tokenizar cartão
    const tokenRes = await asaas.post('/creditCard/tokenize', {
      customer: customerId,
      creditCard: {
        holderName:  cartao.nome,
        number:      cartao.numero,
        expiryMonth: cartao.validade.split('/')[0],
        expiryYear:  cartao.validade.split('/')[1],
        ccv:         cartao.cvv,
      },
      creditCardHolderInfo: {
        name:          nome,
        email:         email,
        cpfCnpj:       titular.cpf,
        phone:         titular.fone || '',
        mobilePhone:   titular.fone || '',
        postalCode:    titular.cep,
        addressNumber: titular.numero,
      },
    });
    const creditCardToken = tokenRes.data.creditCardToken;

    // 3) Criar assinatura recorrente mensal
    const dataVenc = new Date(Date.now() + 86_400_000).toISOString().split('T')[0];

    const cobrancaRes = await asaas.post('/subscriptions', {
      customer:          customerId,
      billingType:       'CREDIT_CARD',
      value:             parseFloat(valor),
      nextDueDate:       dataVenc,
      cycle:             'MONTHLY',
      description:       `Assinatura Faz & Conta — Plano ${plano || 'Mensal'}`,
      externalReference: assinanteId || email,
      creditCardToken,
    });
    const assinatura = cobrancaRes.data;

    // 4) Criar/atualizar assinante no Notion
    //    — funciona com ou sem assinanteId (usa email como chave de upsert)
    try {
      await notion.upsertAssinante({
        email,
        nome,
        plano:            plano || 'men',
        status:           'ativo',
        id_assinatura_mp: assinatura.id,
      });
    } catch (e) {
      console.warn('[Notion] upsertAssinante falhou:', e.message);
    }

    // 5) Registrar pagamento no Notion
    try {
      await notion.criarPagamento({
        idMP:               assinatura.id,
        emailCliente:       email,
        valor:              parseFloat(valor),
        status:             'paid',
        plano:              plano || 'men',
        cupom:              cupom || '',
        external_reference: assinanteId || email,
      });
    } catch (e) {
      console.warn('[Notion] criarPagamento falhou:', e.message);
    }

    return res.json({ ok: true, assinaturaId: assinatura.id });

  } catch (err) {
    const asaasError = err.response?.data;
    console.error('[Asaas] cobrar error:', JSON.stringify(asaasError || err.message));

    const mensagens = {
      'invalid_action':      'Dados do cartão inválidos.',
      'invalid_creditcard':  'Cartão inválido. Verifique os dados.',
      'creditcard_expired':  'Cartão vencido.',
      'insufficient_funds':  'Saldo insuficiente.',
      'creditcard_declined': 'Cartão recusado pela operadora.',
    };
    const codigo = asaasError?.errors?.[0]?.code || '';
    const msg = mensagens[codigo]
      || asaasError?.errors?.[0]?.description
      || 'Pagamento recusado. Tente novamente.';

    return res.status(402).json({ error: msg, codigo });
  }
});

// ── POST /api/asaas/webhook ───────────────────────────────────────────────
// Recebe notificações do Asaas. Configurar no painel:
//   URL: https://www.clubefazeconta.com.br/api/asaas/webhook
//   Eventos: todos os de PAYMENT e SUBSCRIPTION
router.post('/api/asaas/webhook',
  express.raw({ type: '*/*' }),
  async (req, res) => {
    let evento;
    try {
      evento = JSON.parse(req.body.toString());
    } catch (e) {
      return res.status(400).json({ error: 'Payload inválido.' });
    }

    const { event, payment, subscription } = evento;
    console.log('[Asaas Webhook]', event, payment?.id || subscription?.id || '');

    try {
      // ── Pagamento confirmado ──────────────────────────────────────────
      if (event === 'PAYMENT_CONFIRMED' || event === 'PAYMENT_RECEIVED') {
        const ref   = payment?.externalReference || '';
        const email = payment?.customerEmail || '';

        // Atualiza assinante para ativo
        if (email) {
          await notion.upsertAssinante({
            email,
            status: 'ativo',
            id_assinatura_mp: payment?.subscription || payment?.id || '',
          }).catch(e => console.warn('[Notion] webhook upsert falhou:', e.message));
        }

        // Registra pagamento
        await notion.criarPagamento({
          idMP:               payment.id,
          emailCliente:       email,
          valor:              payment.value,
          status:             'paid',
          plano:              'men',
          cupom:              '',
          external_reference: ref,
        }).catch(e => console.warn('[Notion] webhook pagamento falhou:', e.message));
      }

      // ── Pagamento vencido / recusado ──────────────────────────────────
      if (event === 'PAYMENT_OVERDUE' || event === 'PAYMENT_DECLINED') {
        console.warn('[Asaas] Pagamento vencido/recusado:', payment?.id);
        // TODO: notificar equipe (email ou WhatsApp)
      }

      // ── Assinatura cancelada ──────────────────────────────────────────
      if (event === 'SUBSCRIPTION_DELETED') {
        console.warn('[Asaas] Assinatura cancelada:', subscription?.id);
        // TODO: atualizar status do assinante para 'cancelado'
      }

      res.json({ ok: true });
    } catch (e) {
      console.error('[Asaas Webhook] erro:', e.message);
      res.status(500).json({ error: e.message });
    }
  }
);

module.exports = router;
