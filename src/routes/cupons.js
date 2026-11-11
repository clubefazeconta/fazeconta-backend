const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const notion = require('../notion');
const { handleValidationErrors } = require('../utils/validate');
const crypto = require('crypto');

const limiterRestrito = rateLimit({ windowMs: 60_000, max: 20 });

const validarCupom = [
  body('codigo').isString().isLength({ min: 1, max: 50 }).withMessage('Código inválido'),
];

// ── POST /api/cupons/validar ───────────────────────────────────────────────
// Valida se cupom existe, está ativo e tem usos disponíveis
router.post(
  '/api/cupons/validar',
  limiterRestrito,
  validarCupom,
  handleValidationErrors,
  async (req, res) => {
    try {
      const codigo = (req.body.codigo || '').trim().toUpperCase();
      if (!codigo) return res.status(400).json({ error: 'Código obrigatório.' });

      const cupom = await notion.buscarCupom(codigo);
      if (!cupom) return res.status(404).json({ error: 'Cupom inválido ou expirado.' });

      const ativo = cupom.properties['Ativo']?.checkbox;
      const usosDispo = cupom.properties['Usos disponíveis']?.number ?? null;
      let descontoPct = cupom.properties['Desconto %']?.number || 0;

      // Normalizar: se vier como fração (0.05 → 5%)
      if (descontoPct > 0 && descontoPct < 1) descontoPct = descontoPct * 100;

      const descricao =
        cupom.properties['Descrição']?.rich_text?.[0]?.text?.content || '';

      if (!ativo) return res.status(400).json({ error: 'Cupom inválido ou expirado.' });
      if (usosDispo !== null && usosDispo <= 0)
        return res.status(400).json({ error: 'Cupom inválido ou expirado.' });
      if (!descontoPct)
        return res.status(400).json({ error: 'Cupom sem desconto configurado.' });

      res.json({ codigo, desconto_pct: descontoPct, descricao });
    } catch (err) {
      console.error('POST /api/cupons/validar:', err.message);
      res.status(500).json({ error: 'Erro ao validar cupom.' });
    }
  },
);

// ── POST /api/cupons/calcular ──────────────────────────────────────────────
// Calcula o total com plano + extras + cupom (usado pelo frontend)
router.post('/api/cupons/calcular', async (req, res) => {
  try {
    const { plano, extras, cupom } = req.body;
    if (!plano) return res.status(400).json({ error: 'Plano obrigatório.' });

    const planos = await notion.listarPlanos();
    const planoInfo = planos.find((p) => p.codigo === plano);
    if (!planoInfo) return res.status(400).json({ error: 'Plano inválido.' });

    const precoOriginal = parseFloat(planoInfo.preco || 0);
    const precoPromo = parseFloat(planoInfo.preco_promo || 0);
    const precoBase = precoPromo || precoOriginal;  // usado no cálculo
    const descontoPromo =
      precoPromo && precoPromo < precoOriginal ? precoOriginal - precoPromo : 0;

    const numExtras = parseInt(extras) || 0;
    const valorExtras = numExtras * 15;
    const subtotal = precoBase + valorExtras;
    const frete = planoInfo.frete_gratis ? 0 : parseFloat(planoInfo.frete || 0);

    let descontoCupom = 0;
    if (cupom) {
      const cupomData = await notion.buscarCupom(cupom.toUpperCase());
      if (cupomData && cupomData.properties['Ativo']?.checkbox) {
        let pct = cupomData.properties['Desconto %']?.number || 0;
        if (pct > 0 && pct < 1) pct = pct * 100;
        const usos = cupomData.properties['Usos disponíveis']?.number ?? null;
        if (usos === null || usos > 0) {
          descontoCupom = Math.round(subtotal * pct) / 100;
        }
      }
    }

    const total = Math.max(0, subtotal - descontoCupom) + frete;

    return res.json({
      precoBase: precoOriginal,   // preço cheio — para exibir na linha "Box Mensal"
      descontoPromo,
      extras: valorExtras,
      numExtras,
      frete,
      descontoCupom,
      total,
    });
  } catch (err) {
    console.error('POST /api/cupons/calcular:', err.message);
    res.status(500).json({ error: 'Erro ao calcular total.' });
  }
});

// ── POST /api/cupons/usar ──────────────────────────────────────────────────
// Rota interna protegida para decrementar uso do cupom
router.post('/api/cupons/usar', async (req, res) => {
  const internalToken = req.headers['x-internal-token'];
  const expectedToken = crypto
    .createHash('sha256')
    .update(process.env.WEBHOOK_SECRET + '-cupom-100')
    .digest('hex')
    .substring(0, 32);

  if (internalToken !== expectedToken) {
    return res.status(403).json({ error: 'Acesso negado.' });
  }

  try {
    const codigo = (req.body.codigo || '').trim().toUpperCase();
    if (!codigo) return res.status(400).json({ error: 'Código obrigatório.' });
    await notion.usarCupom(codigo);
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/cupons/usar:', err.message);
    res.status(500).json({ error: 'Erro ao registrar uso do cupom.' });
  }
});

module.exports = router;
