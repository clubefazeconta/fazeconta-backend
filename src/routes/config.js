const express = require('express');
const router = express.Router();

router.get('/api/config', (_req, res) => res.json({ mp_public_key: process.env.MP_PUBLIC_KEY }));

module.exports = router;
