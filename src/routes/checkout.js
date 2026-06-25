const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const mp = require('../mp');
const notion = require('../notion');
const { handleValidationErrors } = require('../utils/validate');

const limiterRestrito = rateLimit({ windowMs: 60_000, max: 20 });

const validarCheckout = [
  body('plano').isIn(['exp', 'men']).withMessage('Plano inválido'),
  body('payerEmail').isEmail().withMessage('E-mail inválido'),
  body('extras').optional().isInt({ min: 0, max: 8 }).withMessage('Número de participantes extras inválido'),
  body('cardToken')
    .if((value, { req }) => ['men'].includes(req.body.plano))
    .notEmpty()
    .withMessage('cardToken obrigatório para assinaturas'),
];

async function calcularTotalBackend({ plano, extras, cupom }) {
  const planos = await notion.listarPlanos();
  const planoInfo = planos.find((p) => p.codigo === plano);
  if (!planoInfo) throw new Error('Plano inválido');

  const precoBase = parseFloat(planoInfo.preco_promo || planoInfo.preco);
  const valorExtras = (extras || 0) * 25;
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
      const { plano, cupom, payerEmail, payerNome, payerCPF, cardToken, extras } =
        req.body;

      if (!plano || !payerEmail)
        return res.status(400).json({ error: 'plano e payerEmail são obrigatórios.' });

      console.log(`[CHECKOUT] plano=${plano} cupom=${cupom} extras=${extras}`);
      const { total, desconto } = await calcularTotalBackend({
        plano,
        extras,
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
          extras,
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

      // Pagamento será criado pelo webhook subscription_preapproval
      // para evitar duplicatas. O total_cobrado está nos metadados da assinatura.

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
      const { plano, payerEmail, payerNome, payerCPF, formData, selectedPaymentMethod, cupom, extras } = req.body;

      console.log(`[CHECKOUT/EXP] email=${payerEmail} method=${selectedPaymentMethod} cupom=${cupom}`);

      const { total, desconto } = await calcularTotalBackend({ plano: 'exp', extras, cupom });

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
        extras,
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

      const qrCode = pagamento.point_of_interaction?.transaction_data?.qr_code || null;
      const qrCodeBase64 = pagamento.point_of_interaction?.transaction_data?.qr_code_base64 || null;

      return res.json({
        id: pagamento.id,
        paymentId: pagamento.id,
        status: pagamento.status,
        aprovado: pagamento.status === 'approved',
        ticketUrl,
        qrCode,
        qrCodeBase64,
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

// ── POST /api/carrinho/confirmar ───────────────────────────────────────────
// Calcula total, salva assinante e cria pagamento pendente no Notion
router.post('/api/carrinho/confirmar', async (req, res) => {
  try {
    const { email, nome, whats, plano, extras, cupom, endereco, cor_disco, cor_elastico, assinanteId, detalhes_carrinho } = req.body;
    if (!email || !nome || !plano) return res.status(400).json({ error: 'Dados obrigatórios ausentes.' });

    const { total, _precoBase, _descontoPromo, _valorExtras, _frete, desconto } = await calcularTotalBackend({ plano, extras, cupom });

    // Atualizar assinante — adiciona cupom e detalhes do carrinho
    const resultado = await notion.upsertAssinante({
      email, nome, plano, status: 'lead',
      whats: whats || '',
      cor_disco: cor_disco || '',
      cor_elastico: cor_elastico || '',
      endereco_rua: endereco?.rua || '',
      endereco_numero: endereco?.numero || '',
      endereco_complemento: endereco?.comp || '',
      endereco_cep: endereco?.cep || '',
      endereco_cidade: endereco?.cidade || '',
      endereco_estado: endereco?.uf || '',
      cupom: cupom || '',
      detalhes_carrinho: detalhes_carrinho || '',
    });

    const notionAssinanteId = resultado?.id || assinanteId || null;

    // Criar pagamento pendente vinculado ao assinante
    await notion.criarPagamentoVinculado({
      idAsaas:           '',          // preenchido pelo webhook quando aprovado
      emailCliente:      email,
      valor:             total,
      status:            'pending',
      plano,
      cupom:             cupom || '',
      assinanteNotionId: notionAssinanteId,
    });

    return res.json({
      ok: true,
      assinanteId: notionAssinanteId,
      financeiro: {
        precoBase:      _precoBase,
        extras:         _valorExtras,
        frete:          _frete,
        descontoPromo:  _descontoPromo || 0,
        descontoCupom:  desconto,
        total,
        cupomAplicado:  cupom && desconto > 0 ? cupom.toUpperCase() : null,
      },
    });
  } catch (err) {
    console.error('POST /api/carrinho/confirmar:', err.message);
    res.status(500).json({ error: 'Erro ao confirmar carrinho.' });
  }
});

module.exports = router;
