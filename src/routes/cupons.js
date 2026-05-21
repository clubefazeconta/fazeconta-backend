const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const notion = require('../notion');

const limiterRestrito = rateLimit({ windowMs: 60_000, max: 20 });

const validarCupom = [
  body('codigo').isString().isLength({ min: 1, max: 50 }).withMessage('Código inválido'),
];

router.post('/api/cupons/validar', limiterRestrito, validarCupom, async (req, res) => {
  try {
    const codigo = (req.body.codigo || '').trim().toUpperCase();
    if (!codigo) return res.status(400).json({ error: 'Código obrigatório.' });

    const cupom = await notion.buscarCupom(codigo);
    if (!cupom) return res.status(404).json({ error: 'Cupom não encontrado.' });

    const ativo = cupom.properties['Ativo']?.checkbox;
    const usosDispo = cupom.properties['Usos disponíveis']?.number;
    const descontoPct = cupom.properties['Desconto %']?.number || 0;
    const descricao = cupom.properties['Descrição']?.rich_text?.[0]?.text?.content || '';

    if (!ativo) return res.status(400).json({ error: 'Cupom inativo.' });
    if (usosDispo !== null && usosDispo <= 0)
      return res.status(400).json({ error: 'Cupom esgotado.' });
    if (!descontoPct) return res.status(400).json({ error: 'Cupom sem desconto configurado.' });

    res.json({ codigo, desconto_pct: descontoPct, descricao });
  } catch (err) {
    console.error('POST /api/cupons/validar:', err.message);
    res.status(500).json({ error: 'Erro ao validar cupom.' });
  }
});

router.post('/api/cupons/usar', limiterRestrito, validarCupom, async (req, res) => {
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
