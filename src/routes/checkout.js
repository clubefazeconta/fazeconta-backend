const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const mp = require('../mp');
const notion = require('../notion');
const { handleValidationErrors } = require('../utils/validate');

const limiterRestrito = rateLimit({ windowMs: 60_000, max: 20 });

const validarCheckout = [
  body('plano').isIn(['exp', 'men', 'anu']).withMessage('Plano inválido'),
  body('payerEmail').isEmail().withMessage('E-mail inválido'),
  body('adultos').optional().isInt({ min: 1, max: 4 }).withMessage('Número de adultos inválido'),
  body('criancas').optional().isInt({ min: 1, max: 4 }).withMessage('Número de crianças inválido'),
  body('cardToken')
    .if((value, { req }) => ['men', 'anu'].includes(req.body.plano))
    .notEmpty()
    .withMessage('cardToken obrigatório para assinaturas'),
];

async function calcularTotalBackend({ plano, adultos, criancas, cupom }) {
  const planos = await notion.listarPlanos();
  const planoInfo = planos.find((p) => p.codigo === plano);
  if (!planoInfo) throw new Error('Plano inválido');

  const precoBase = parseFloat(planoInfo.preco_promo || planoInfo.preco);
  const totalAC = (adultos || 1) + (criancas || 1);
  const extras = Math.max(0, totalAC - 2);
  const valorExtras = extras * 30;
  const subtotal = precoBase + valorExtras;
  const frete = planoInfo.frete_gratis ? 0 : parseFloat(planoInfo.frete || 0);

  let desconto = 0;
  if (cupom) {
    const cupomData = await notion.buscarCupom(cupom.toUpperCase());
    if (cupomData && cupomData.properties['Ativo']?.checkbox) {
      let descontoPct = cupomData.properties['Desconto %']?.number || 0;
      // Normalizar: se o valor for menor que 1, provavelmente é fração (0.10 para 10%)
      if (descontoPct > 0 && descontoPct < 1) {
        descontoPct = descontoPct * 100;
      }
      const usosDispo = cupomData.properties['Usos disponíveis']?.number;
      if (usosDispo === null || usosDispo > 0) {
        desconto = Math.round(subtotal * descontoPct) / 100;
      }
    }
  }

  return {
    total: Math.max(0, subtotal - desconto) + frete,
    _precoBase: precoBase,
    _valorExtras: valorExtras,
    _frete: frete,
    desconto,
  };
}

function baseUrl() {
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return (process.env.ALLOWED_ORIGINS || '').split(',')[0]?.trim() || '';
}

router.post(
  '/api/mp/checkout',
  limiterRestrito,
  validarCheckout,
  handleValidationErrors,
  async (req, res) => {
    try {
      const { plano, cupom, payerEmail, payerNome, payerCPF, cardToken, adultos, criancas } =
        req.body;

      if (!plano || !payerEmail)
        return res.status(400).json({ error: 'plano e payerEmail são obrigatórios.' });

      console.log(`[CHECKOUT] plano=${plano} cupom=${cupom} adultos=${adultos} criancas=${criancas}`);
      const { total, desconto } = await calcularTotalBackend({
        plano,
        adultos,
        criancas,
        cupom,
      });
      console.log(`[CHECKOUT] total calculado=${total} desconto=${desconto}`);
      if (total < 0.01) return res.status(400).json({ error: 'Valor inválido.' });

      // Logar divergência para auditoria
      if (req.body.total !== undefined) {
        const totalCliente = parseFloat(req.body.total);
        if (Math.abs(totalCliente - total) > 0.01) {
          console.warn(
            `[AUDITORIA] Divergência de total: ` +
              `cliente=${totalCliente} backend=${total} ` +
              `email=${payerEmail} plano=${plano}`,
          );
        }
      }

      const base = baseUrl();

      if (plano === 'exp') {
        // Cria preferência e retorna preferenceId para o Bricks payment inicializar
        const preferencia = await mp.criarPreferencia({
          total,
          payerEmail,
          plano,
          base,
          cupom,
          adultos,
          criancas,
          desconto,
        });
        return res.json({
          preferenceId: preferencia.id,
          init_point: preferencia.init_point,
        });
      }

      if (!cardToken)
        return res.status(400).json({ error: 'cardToken obrigatório para planos de assinatura.' });

      const assinatura = await mp.criarAssinatura({
        plano,
        total,
        payerEmail,
        payerNome,
        payerCPF,
        cardToken,
        base,
        cupom,
        desconto,
      });

      await notion.upsertAssinante({
        email: payerEmail,
        nome: payerNome,
        plano,
        status: 'aguardando_pagamento',
        id_assinatura_mp: assinatura.id,
        data_inicio: new Date().toISOString(),
        cupom: cupom || undefined,
      });

      // Salva o pagamento com o valor real calculado pelo backend
      await notion.criarPagamento({
        idMP: assinatura.id,
        emailCliente: payerEmail,
        valor: total,
        status: assinatura.status === 'authorized' ? 'approved' : 'pending',
        plano,
        cupom: cupom || null,
      });

      return res.json({
        assinatura_id: assinatura.id,
        status: assinatura.status,
        aprovado: assinatura.status === 'authorized',
      });
    } catch (err) {
      console.error('POST /api/mp/checkout:', err.message);
      res.status(500).json({ error: 'Erro ao processar pagamento.' });
    }
  },
);

// ── Pagamento único exp via Bricks (Pix, boleto, cartão) ─────────────────
router.post(
  '/api/mp/checkout/exp',
  limiterRestrito,
  handleValidationErrors,
  async (req, res) => {
    try {
      const { plano, payerEmail, payerNome, payerCPF, formData, selectedPaymentMethod, cupom, adultos, criancas } = req.body;

      console.log(`[CHECKOUT/EXP] email=${payerEmail} method=${selectedPaymentMethod} cupom=${cupom}`);

      const { total, desconto } = await calcularTotalBackend({ plano: 'exp', adultos, criancas, cupom });

      const base = baseUrl();
      const pagamento = await mp.criarPagamentoUnico({
        total,
        payerEmail,
        payerNome,
        payerCPF,
        formData,
        selectedPaymentMethod,
        plano: 'exp',
        base,
        cupom,
        adultos,
        criancas,
        desconto,
      });

      console.log(`[CHECKOUT/EXP] pagamento id=${pagamento.id} status=${pagamento.status}`);

      // Salva no Notion imediatamente
      await notion.upsertAssinante({
        email: payerEmail,
        nome: payerNome,
        plano: 'exp',
        status: pagamento.status === 'approved' ? 'ativo' : 'aguardando_pagamento',
        cupom: cupom || undefined,
      });

      if (pagamento.status === 'approved' && cupom) {
        await notion.usarCupom(cupom);
      }

      const ticketUrl =
        pagamento.point_of_interaction?.transaction_data?.ticket_url ||
        pagamento.transaction_details?.external_resource_url ||
        null;

      return res.json({
        id: pagamento.id,
        paymentId: pagamento.id,
        status: pagamento.status,
        aprovado: pagamento.status === 'approved',
        ticketUrl,
      });
    } catch (err) {
      console.error('POST /api/mp/checkout/exp:', err.message, err.cause || '');
      res.status(500).json({ error: 'Erro ao processar pagamento.' });
    }
  },
);

// ── Polling de status do pagamento ───────────────────────────────────────
router.get('/api/mp/pagamento/:id/status', async (req, res) => {
  try {
    const pagamento = await mp.buscarPagamento(req.params.id);
    res.json({ status: pagamento.status, aprovado: pagamento.status === 'approved' });
  } catch (err) {
    res.status(500).json({ error: 'Erro ao verificar status.' });
  }
});

module.exports = router;
