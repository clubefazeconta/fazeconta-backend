const express = require('express');
const router = express.Router();
const notion = require('../notion');

router.get('/api/planos', async (_req, res) => {
  try {
    res.json(await notion.listarPlanos());
  } catch (err) {
    console.error('GET /api/planos:', err.message);
    res.status(500).json({ error: 'Erro ao buscar planos.' });
  }
});

// Retorna a oferta ativa (se houver e ainda não tiver expirado)
router.get('/api/oferta', async (_req, res) => {
  try {
    const planos = await notion.listarPlanos();
    const agora = new Date();

    const oferta = planos.find((p) => {
      if (!p.oferta_ativa) return false;
      if (!p.preco_promo) return false;
      if (p.oferta_termina_em && new Date(p.oferta_termina_em) <= agora) return false;
      return true;
    });

    if (!oferta) return res.json({ ativa: false });

    res.json({
      ativa: true,
      codigo: oferta.codigo,
      nome: oferta.nome,
      preco_original: oferta.preco,
      preco_promo: oferta.preco_promo,
      termina_em: oferta.oferta_termina_em,
      texto: oferta.oferta_texto || 'Oferta por tempo limitado',
      texto_botao: oferta.oferta_texto_botao || 'Aproveitar oferta',
    });
  } catch (err) {
    console.error('GET /api/oferta:', err.message);
    res.status(500).json({ error: 'Erro ao buscar oferta.' });
  }
});

module.exports = router;
