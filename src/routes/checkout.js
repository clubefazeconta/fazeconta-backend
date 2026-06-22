const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const mp = require('../mp');
const notion = require('../notion');
const { handleValidationErrors } = require('../utils/validate');

// TEMPORÁRIO: Desabilitar máscara de email para debugging (remover após testes)
const MASCARAR_EMAIL = false;

function formatarEmail(email) {
  if (!email) return 'N/A';
  if (MASCARAR_EMAIL) {
    return email.substring(0, 3) + '***@' + email.split('@')[1];
  }
  return email;
}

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
    try {
      const cupomData = await notion.buscarCupom(cupom.toUpperCase());
      if (cupomData && cupomData.properties['Ativo']?.checkbox) {
        let descontoPct = cupomData.properties['Desconto %']?.number || 0;
        // Normalizar: se o valor for menor que 1, provavelmente é fração (0.10 para 10%)
        // Mas também verificar se está em formato correto (ex: 50 para 50%)
        if (descontoPct > 0 && descontoPct < 1) {
          descontoPct = descontoPct * 100;
        }
        // Limitar desconto a 100% máximo para evitar valores negativos
        descontoPct = Math.min(descontoPct, 100);
        
        const usosDispo = cupomData.properties['Usos disponíveis']?.number;
        // Só aplicar cupom se houver usos disponíveis (null significa ilimitado)
        if (usosDispo === null || usosDispo > 0) {
          desconto = Math.round(subtotal * descontoPct) / 100;
          // Garantir que desconto não excede o subtotal
          desconto = Math.min(desconto, subtotal);
        }
      }
    } catch (e) {
      console.warn('[CALCULAR_TOTAL] Erro ao buscar cupom, ignorando desconto:', e.message);
    }
  }

  const totalComDesconto = Math.max(0, subtotal - desconto) + frete;

  return {
    total: totalComDesconto,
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

      console.log(`[CHECKOUT] Iniciando checkout - plano=${plano} email=${formatarEmail(payerEmail)} cupom=${cupom} extras=${extras}`);
      const { total, desconto } = await calcularTotalBackend({
        plano,
        extras,
        cupom,
      });
      console.log(`[CHECKOUT] Total calculado - R$${total.toFixed(2)} desconto=R$${desconto.toFixed(2)} email=${formatarEmail(payerEmail)}`);
      if (total < 0.01) return res.status(400).json({ error: 'Valor inválido.' });

      // Logar divergência para auditoria
      if (req.body.total !== undefined) {
        const totalCliente = parseFloat(req.body.total);
        if (Math.abs(totalCliente - total) > 0.01) {
          console.warn(
            `[AUDITORIA] Divergência de total: ` +
              `cliente=${totalCliente} backend=${total} ` +
              `email=${formatarEmail(payerEmail)} plano=${plano}`,
          );
        }
      }

      const base = baseUrl();

      if (plano === 'exp') {
        // Cria preferência e retorna preferenceId para o Bricks payment inicializar
        console.log(`[CHECKOUT] Criando preferência pagamento único - email=${formatarEmail(payerEmail)} valor=R$${total.toFixed(2)}`);
        const preferencia = await mp.criarPreferencia({
          total,
          payerEmail,
          plano,
          base,
          cupom,
          extras,
          desconto,
        });
        console.log(`[CHECKOUT] Preferência criada - id=${preferencia.id} email=${formatarEmail(payerEmail)}`);
        return res.json({
          preferenceId: preferencia.id,
          init_point: preferencia.init_point,
        });
      }

      if (!cardToken)
        return res.status(400).json({ error: 'cardToken obrigatório para planos de assinatura.' });

      console.log(`[CHECKOUT] Salvando assinante no Notion - email=${formatarEmail(payerEmail)} plano=${plano}`);
      await notion.upsertAssinante({
        email: payerEmail,
        nome: payerNome,
        plano,
        status: 'aguardando_pagamento',
        cupom: cupom || undefined,
      });

      console.log(`[CHECKOUT] Criando assinatura MP - email=${formatarEmail(payerEmail)} plano=${plano} valor=R$${total.toFixed(2)}`);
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
      console.log(`[CHECKOUT] Assinatura MP criada - id=${assinatura.id} status=${assinatura.status} email=${formatarEmail(payerEmail)}`);

      console.log(`[CHECKOUT] Atualizando assinante no Notion com ID MP - email=${formatarEmail(payerEmail)} id_mp=${assinatura.id}`);
      await notion.upsertAssinante({
        email: payerEmail,
        nome: payerNome,
        plano,
        // Se a assinatura já vier autorizada, marca como ativo imediatamente
        // O webhook continuará sendo necessário para atualizações futuras
        status: assinatura.status === 'authorized' ? 'ativo' : 'aguardando_pagamento',
        id_assinatura_mp: assinatura.id,
        cupom: cupom || undefined,
      });

      // Pagamento será criado pelo webhook subscription_preapproval
      // para evitar duplicatas. O total_cobrado está nos metadados da assinatura.

      console.log(`[CHECKOUT] Checkout finalizado - email=${formatarEmail(payerEmail)} assinatura_id=${assinatura.id} status=${assinatura.status}`);
      return res.json({
        assinatura_id: assinatura.id,
        status: assinatura.status,
      });
    } catch (err) {
      const emailErro = req.body?.payerEmail ? formatarEmail(req.body.payerEmail) : 'N/A';
      console.error(`[CHECKOUT] Erro no checkout - email=${emailErro} erro=${err.message}`);
      
      // Mensagens específicas para erros conhecidos do Mercado Pago
      if (err.message && err.message.includes('real or test users')) {
        return res.status(400).json({ error: 'Email não é um usuário de teste do Mercado Pago. Use um email de teste válido.' });
      }
      
      if (err.message && err.message.includes('CC_VAL_433')) {
        return res.status(400).json({ error: 'Cartão inválido ou expirado. Tente outro cartão.' });
      }
      
      if (err.message && err.message.includes('CC_VAL_')) {
        return res.status(400).json({ error: 'Erro na validação do cartão. Verifique os dados e tente novamente.' });
      }
      
      if (err.message && err.message.includes('E_')) {
        return res.status(400).json({ error: 'Erro no cartão. Entre em contato com o banco ou tente outro cartão.' });
      }
      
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

      console.log(`[CHECKOUT/EXP] Iniciando pagamento único - email=${formatarEmail(payerEmail)} method=${selectedPaymentMethod} cupom=${cupom}`);

      const { total, desconto } = await calcularTotalBackend({ plano: 'exp', extras, cupom });

      const base = baseUrl();
      console.log(`[CHECKOUT/EXP] Criando pagamento único - email=${formatarEmail(payerEmail)} valor=R$${total.toFixed(2)} method=${selectedPaymentMethod}`);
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

      console.log(`[CHECKOUT/EXP] Pagamento criado - id=${pagamento.id} status=${pagamento.status} email=${formatarEmail(payerEmail)}`);

      // Salva no Notion imediatamente
      console.log(`[CHECKOUT/EXP] Salvando assinante no Notion - email=${formatarEmail(payerEmail)} plano=exp status=${pagamento.status === 'approved' ? 'ativo' : 'aguardando_pagamento'}`);
      await notion.upsertAssinante({
        email: payerEmail,
        nome: payerNome,
        plano: 'exp',
        status: pagamento.status === 'approved' ? 'ativo' : 'aguardando_pagamento',
        cupom: cupom || undefined,
      });

      if (pagamento.status === 'approved' && cupom) {
        console.log(`[CHECKOUT/EXP] Usando cupom - email=${formatarEmail(payerEmail)} cupom=${cupom}`);
        await notion.usarCupom(cupom);
      }

      const ticketUrl =
        pagamento.point_of_interaction?.transaction_data?.ticket_url ||
        pagamento.transaction_details?.external_resource_url ||
        null;

      const qrCode = pagamento.point_of_interaction?.transaction_data?.qr_code || null;
      const qrCodeBase64 = pagamento.point_of_interaction?.transaction_data?.qr_code_base64 || null;

      console.log(`[CHECKOUT/EXP] Pagamento único finalizado - email=${formatarEmail(payerEmail)} payment_id=${pagamento.id} status=${pagamento.status} aprovado=${pagamento.status === 'approved'}`);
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
      const emailErro = req.body?.payerEmail ? formatarEmail(req.body.payerEmail) : 'N/A';
      console.error(`[CHECKOUT/EXP] Erro no pagamento único - email=${emailErro} erro=${err.message}`);
      
      // Mensagens específicas para erros conhecidos do Mercado Pago
      if (err.message && err.message.includes('real or test users')) {
        return res.status(400).json({ error: 'Email não é um usuário de teste do Mercado Pago. Use um email de teste válido.' });
      }
      
      if (err.message && err.message.includes('CC_VAL_433')) {
        return res.status(400).json({ error: 'Cartão inválido ou expirado. Tente outro cartão.' });
      }
      
      if (err.message && err.message.includes('CC_VAL_')) {
        return res.status(400).json({ error: 'Erro na validação do cartão. Verifique os dados e tente novamente.' });
      }
      
      if (err.message && err.message.includes('E_')) {
        return res.status(400).json({ error: 'Erro no cartão. Entre em contato com o banco ou tente outro cartão.' });
      }
      
      res.status(500).json({ error: 'Erro ao processar pagamento.' });
    }
  },
);

// ── Polling de status do pagamento ───────────────────────────────────────
router.get('/api/mp/pagamento/:id/status', async (req, res) => {
  try {
    const pagamentoId = req.params.id;
    console.log(`[POLLING] Verificando status pagamento - id=${pagamentoId}`);
    const pagamento = await mp.buscarPagamento(pagamentoId);
    console.log(`[POLLING] Status pagamento - id=${pagamentoId} status=${pagamento.status}`);
    res.json({ status: pagamento.status, aprovado: pagamento.status === 'approved' });
  } catch (err) {
    console.error(`[POLLING] Erro ao verificar status pagamento - id=${req.params.id} erro=${err.message}`);
    res.status(500).json({ error: 'Erro ao verificar status.' });
  }
});

// ── Polling de status da assinatura ───────────────────────────────────────
router.get('/api/mp/assinatura/:id/status', async (req, res) => {
  try {
    const assinaturaId = req.params.id;
    console.log(`[POLLING] Verificando status assinatura - id=${assinaturaId}`);
    const assinatura = await mp.buscarAssinatura(assinaturaId);
    console.log(`[POLLING] Status assinatura - id=${assinaturaId} status=${assinatura.status}`);
    res.json({ status: assinatura.status, aprovado: assinatura.status === 'authorized' || assinatura.status === 'approved' });
  } catch (err) {
    console.error(`[POLLING] Erro ao verificar status assinatura - id=${req.params.id} erro=${err.message}`);
    res.status(500).json({ error: 'Erro ao verificar status.' });
  }
});

module.exports = router;
