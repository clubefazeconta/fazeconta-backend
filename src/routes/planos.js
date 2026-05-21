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

module.exports = router;
