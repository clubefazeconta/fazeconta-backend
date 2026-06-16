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
// Regra: só vai para o banner se tiver oferta_termina_em preenchida.
// Se houver mais de uma, prioriza a que tem data mais próxima.
router.get('/api/oferta', async (_req, res) => {
  try {
    const planos = await notion.listarPlanos();
    const agora = new Date();

    const candidatas = planos.filter((p) => {
      if (!p.oferta_ativa) return false;
      if (!p.preco_promo) return false;
      if (!p.oferta_termina_em) return false; // sem data = não vai pro banner
      if (new Date(p.oferta_termina_em) <= agora) return false; // expirada
      return true;
    });

    if (!candidatas.length) return res.json({ ativa: false });

    // Prioriza a que termina primeiro
    const oferta = candidatas.sort(
      (a, b) => new Date(a.oferta_termina_em) - new Date(b.oferta_termina_em)
    )[0];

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
