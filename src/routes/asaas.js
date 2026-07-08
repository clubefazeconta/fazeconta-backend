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

// ── Trava contra chamadas duplicadas de /api/asaas/cobrar ──────────────────
// Problema real que já aconteceu: duplo clique, reload da página, app do banco
// derrubando a aba (comum ao trocar de app pra pegar o CVV) — qualquer um desses
// disparava uma assinatura NOVA no Asaas a cada chamada, sem checar se o mesmo
// cliente já tinha uma em andamento. Como a cobrança agora é imediata, isso
// virava uma cobrança real duplicada na hora, sem nenhuma proteção.
//
// Duas camadas de proteção:
//  1) Lock em memória por e-mail — serializa chamadas simultâneas (ex: duplo
//     clique, onde as duas requisições chegam quase juntas).
//  2) Checagem de assinatura ativa já existente no próprio Asaas — pega o caso
//     de chamadas não-simultâneas (ex: segunda tentativa minutos depois).
const _locksCobranca = new Map();
async function withLockCobranca(chave, fn) {
  while (_locksCobranca.has(chave)) await _locksCobranca.get(chave);
  let liberar;
  const p = new Promise((r) => { liberar = r; });
  _locksCobranca.set(chave, p);
  try {
    return await fn();
  } finally {
    _locksCobranca.delete(chave);
    liberar();
  }
}

// Verifica se o cliente já tem uma assinatura ativa no Asaas.
// Retorna a assinatura existente (pra reaproveitar) ou null se não achar nenhuma.
async function buscarAssinaturaAtivaDoCliente(customerId) {
  try {
    const r = await asaas.get('/subscriptions', { params: { customer: customerId, status: 'ACTIVE' } });
    return r.data?.data?.[0] || null;
  } catch (e) {
    console.warn('[Asaas] buscar assinatura ativa falhou:', e.message);
    return null;
  }
}

// ── Helper: buscar ou criar cliente no Asaas ──────────────────────────────
async function buscarOuCriarCliente({ nome, email, cpf, fone, cep, numero }) {
  const busca = await asaas.get('/customers', { params: { email, limit: 1 } });
  if (busca.data?.data?.length > 0) {
    // Atualiza cliente existente com dados mais recentes
    const clienteId = busca.data.data[0].id;
    await asaas.post(`/customers/${clienteId}`, {
      name:          nome,
      cpfCnpj:       cpf,
      phone:         fone || '',
      mobilePhone:   fone || '',
      postalCode:    cep || '',
      addressNumber: numero || '',
    }).catch(() => {}); // não crítico
    return clienteId;
  }

  const criacao = await asaas.post('/customers', {
    name:          nome,
    email:         email,
    cpfCnpj:       cpf,
    phone:         fone || '',
    mobilePhone:   fone || '',
    postalCode:    cep || '',
    addressNumber: numero || '',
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

  const chaveLock = email.toLowerCase().trim();

  try {
    return await withLockCobranca(chaveLock, async () => {
      // 1) Buscar ou criar cliente no Asaas
      const customerId = await buscarOuCriarCliente({
        nome, email, cpf: titular.cpf, fone: titular.fone,
        cep: titular.cep, numero: titular.numero,
      });

      // 1.1) Já existe assinatura ativa pra esse cliente? Não cria outra —
      //      reaproveita a que já existe (protege contra chamadas repetidas
      //      que não foram simultâneas, ex: nova tentativa minutos depois).
      const assinaturaExistente = await buscarAssinaturaAtivaDoCliente(customerId);
      if (assinaturaExistente) {
        console.warn('[Asaas] Assinatura já existe pra esse cliente, ignorando duplicata:', assinaturaExistente.id);
        try {
          await notion.upsertAssinante({
            email, nome, plano: plano || 'men',
            status: 'aguardando_pagamento',
            id_assinatura_mp: assinaturaExistente.id,
          });
        } catch (e) {
          console.warn('[Notion] upsertAssinante (duplicata) falhou:', e.message);
        }
        return res.json({ ok: true, assinaturaId: assinaturaExistente.id, jaExistia: true });
      }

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
      // nextDueDate = hoje (fuso de Brasília) → Asaas cobra o cartão imediatamente na criação.
      // Usamos toLocaleDateString('en-CA', ...) pois retorna YYYY-MM-DD já no fuso certo,
      // evitando o bug de Date.now()/toISOString() (que usa UTC e podia pular pro dia errado
      // dependendo da hora do dia em que a assinatura era criada).
      const dataVenc = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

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

      // 3.1) Buscar ID da primeira cobrança gerada pela assinatura
      let primeiraCobrancaId = '';
      try {
        const cobrancas = await asaas.get(`/subscriptions/${assinatura.id}/payments`, { params: { limit: 1 } });
        primeiraCobrancaId = cobrancas.data?.data?.[0]?.id || '';
      } catch (e) {
        console.warn('[Asaas] buscar primeira cobrança falhou:', e.message);
      }

      // 4) Atualizar assinante no Notion com ID da assinatura
      //    Status permanece 'lead' até o webhook PAYMENT_CONFIRMED confirmar
      try {
        await notion.upsertAssinante({
          email,
          nome,
          plano:            plano || 'men',
          status:           'aguardando_pagamento',
          id_assinatura_mp: assinatura.id,
        });
      } catch (e) {
        console.warn('[Notion] upsertAssinante falhou:', e.message);
      }

      // 5) Atualizar pagamento pendente no Notion com o ID real da cobrança Asaas
      if (primeiraCobrancaId && assinanteId) {
        try {
          const pagPendente = await notion.buscarPagamentoPendentePorAssinante(assinanteId);
          if (pagPendente) {
            await notion.atualizarPagamentoPorIdAsaas(primeiraCobrancaId, 'pending', assinanteId);
            console.log('[Notion] Pagamento pendente atualizado com ID:', primeiraCobrancaId);
          }
        } catch (e) {
          console.warn('[Notion] atualizar ID cobrança falhou:', e.message);
        }
      }

      return res.json({ ok: true, assinaturaId: assinatura.id });
    });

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
// Eventos configurados no Asaas:
//   PAYMENT_CONFIRMED, PAYMENT_RECEIVED, PAYMENT_OVERDUE,
//   PAYMENT_CREDIT_CARD_CAPTURE_REFUSED, SUBSCRIPTION_DELETED,
//   SUBSCRIPTION_INACTIVATED
router.post('/api/asaas/webhook',
  async (req, res) => {
    // ── Validar token do Asaas ──────────────────────────────────────────
    const tokenRecebido = req.headers['asaas-access-token'] || '';
    const tokenEsperado = ASAAS_ENV === 'sandbox'
      ? (process.env.ASAAS_WEBHOOK_TOKEN_SANDBOX || '')
      : (process.env.ASAAS_WEBHOOK_TOKEN || '');
    if (tokenEsperado && tokenRecebido !== tokenEsperado) {
      console.warn('[Asaas Webhook] token inválido');
      return res.status(401).json({ error: 'Token inválido.' });
    }

    // Body pode chegar como Buffer (raw) ou objeto (json já parseado)
    let evento;
    try {
      if (Buffer.isBuffer(req.body)) {
        evento = JSON.parse(req.body.toString('utf8'));
      } else if (typeof req.body === 'string') {
        evento = JSON.parse(req.body);
      } else {
        evento = req.body;
      }
    } catch (e) {
      console.error('[Asaas Webhook] parse error:', e.message);
      return res.status(400).json({ error: 'Payload inválido.' });
    }

    if (!evento || !evento.event) {
      console.error('[Asaas Webhook] evento inválido:', JSON.stringify(evento));
      return res.status(400).json({ error: 'Payload inválido.' });
    }

    const { event, payment, subscription } = evento;
    console.log('[Asaas Webhook]', event, payment?.id || subscription?.id || '');

    try {

      // ── PAYMENT_CONFIRMED / PAYMENT_RECEIVED ──────────────────────────
      // Pagamento aprovado → ativa assinante + atualiza/cria pagamento no Notion
      if (event === 'PAYMENT_CONFIRMED' || event === 'PAYMENT_RECEIVED') {
        const email          = payment?.customerEmail || '';
        const assinanteRef   = payment?.externalReference || '';
        const idAsaas        = payment?.id || '';
        const idAssinatura   = payment?.subscription || '';

        console.log('[Webhook] email:', email, '| ref:', assinanteRef, '| sub:', idAssinatura);

        // 1) Buscar assinante
        let assinanteNotionId = null;
        let assinanteEmail    = email;

        // Tenta pelo externalReference (UUID do Notion)
        if (assinanteRef && assinanteRef.includes('-')) {
          const ass = await notion.buscarAssinantePorNotionId(assinanteRef).catch(() => null);
          console.log('[Webhook] busca por UUID:', ass ? 'encontrado' : 'não encontrado');
          if (ass) {
            assinanteNotionId = ass.id;
            assinanteEmail = ass.properties?.['E-mail']?.email || email;
          }
        }
        // Tenta pelo email
        if (!assinanteNotionId && assinanteEmail) {
          const ass = await notion.buscarAssinantePorEmail(assinanteEmail).catch(() => null);
          console.log('[Webhook] busca por email:', ass ? 'encontrado' : 'não encontrado');
          if (ass) assinanteNotionId = ass.id;
        }
        // Tenta pela assinatura do Asaas
        if (!assinanteNotionId && idAssinatura) {
          const ass = await notion.buscarAssinantePorIdAssinatura(idAssinatura).catch(() => null);
          console.log('[Webhook] busca por assinatura:', ass ? 'encontrado' : 'não encontrado');
          if (ass) {
            assinanteNotionId = ass.id;
            assinanteEmail = ass.properties?.['E-mail']?.email || assinanteEmail;
          }
        }
        console.log('[Webhook] assinanteNotionId:', assinanteNotionId || 'NÃO ENCONTRADO');

        // 2) Ativar assinante — usa ID direto se disponível, senão email
        if (assinanteNotionId) {
          await notion.atualizarAssinantePorId(assinanteNotionId, {
            status: 'ativo',
            id_assinatura_mp: idAssinatura || idAsaas,
          }).catch(e => console.warn('[Notion] ativar assinante por ID falhou:', e.message));
          console.log('[Notion] Assinante ativado:', assinanteNotionId);
        } else if (assinanteEmail) {
          await notion.upsertAssinante({
            email:            assinanteEmail,
            status:           'ativo',
            id_assinatura_mp: idAssinatura || idAsaas,
          }).catch(e => console.warn('[Notion] ativar assinante por email falhou:', e.message));
        }

        // 3) Tentar atualizar pagamento pendente existente (primeira cobrança)
        //    Se não encontrar, cria novo (cobranças recorrentes mensais)
        const atualizado = await notion.atualizarPagamentoPorIdAsaas(idAsaas, 'approved', assinanteNotionId)
          .catch(() => null);

        if (!atualizado) {
          // Cobrança recorrente mensal — cria novo registro vinculado ao assinante
          await notion.criarPagamentoVinculado({
            idAsaas,
            emailCliente:      assinanteEmail,
            valor:             payment.value,
            status:            'approved',
            plano:             'men',
            cupom:             '',
            assinanteNotionId,
          }).catch(e => console.warn('[Notion] criar pagamento recorrente falhou:', e.message));
        }
      }

      // ── PAYMENT_OVERDUE ───────────────────────────────────────────────
      // Cobrança vencida → registra pagamento vencido + marca assinante inadimplente
      if (event === 'PAYMENT_OVERDUE') {
        const ref   = payment?.externalReference || '';
        const email = payment?.customerEmail || '';
        console.warn('[Asaas] Cobrança vencida:', payment?.id, ref);

        // Registra na BD Pagamentos como vencido
        await notion.criarPagamento({
          idMP:               payment?.id || '',
          emailCliente:       email,
          valor:              payment?.value || 0,
          status:             'pending',   // pendente = aguardando pagamento
          plano:              'men',
          cupom:              '',
          external_reference: ref,
        }).catch(e => console.warn('[Notion] registrar vencido falhou:', e.message));

        // Marca assinante como inadimplente (se tiver email ou ref)
        if (email) {
          await notion.upsertAssinante({
            email,
            status: 'inadimplente',
          }).catch(e => console.warn('[Notion] marcar inadimplente falhou:', e.message));
        }
      }

      // ── PAYMENT_CREDIT_CARD_CAPTURE_REFUSED ───────────────────────────
      // Cartão recusado → registra tentativa na BD de Pagamentos
      if (event === 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED' || event === 'PAYMENT_DECLINED') {
        const email = payment?.customerEmail || '';
        const ref   = payment?.externalReference || '';
        console.warn('[Asaas] Cartão recusado:', payment?.id, email);
        await notion.criarPagamento({
          idMP:               payment?.id || '',
          emailCliente:       email,
          valor:              payment?.value || 0,
          status:             'rejected',
          plano:              'men',
          cupom:              '',
          external_reference: ref,
        }).catch(e => console.warn('[Notion] registrar recusado falhou:', e.message));
      }

      // ── SUBSCRIPTION_DELETED / SUBSCRIPTION_INACTIVATED ──────────────
      // Assinatura cancelada ou inativada → atualiza Notion
      if (event === 'SUBSCRIPTION_DELETED' || event === 'SUBSCRIPTION_INACTIVATED') {
        const email = subscription?.customer?.email || '';
        console.warn('[Asaas] Assinatura cancelada/inativada:', subscription?.id, email);
        if (email) {
          await notion.upsertAssinante({
            email,
            status: 'cancelado',
          }).catch(e => console.warn('[Notion] marcar cancelado falhou:', e.message));
        }
      }

      res.json({ ok: true });
    } catch (e) {
      console.error('[Asaas Webhook] erro:', e.message);
      res.status(500).json({ error: e.message });
    }
  }
);

module.exports = router;
