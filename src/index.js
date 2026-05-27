require('dotenv').config();

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const path = require('path');

// Rotas
const configRouter = require('./routes/config');
const planosRouter = require('./routes/planos');
const assinantesRouter = require('./routes/assinantes');
const checkoutRouter = require('./routes/checkout');
const webhookRouter = require('./routes/webhook');
const cuponsRouter = require('./routes/cupons');

// ── Validação de variáveis obrigatórias ────────────────────────────────────
const REQUIRED_ENV = [
  'NOTION_TOKEN',
  'NOTION_DB_ASSINANTES',
  'NOTION_DB_PAGAMENTOS',
  'NOTION_DB_CUPONS',
  'MP_ACCESS_TOKEN',
  'WEBHOOK_SECRET',
  'ALLOWED_ORIGINS',
  'MP_PUBLIC_KEY',
];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`❌ Variável ausente: ${key}`);
    process.exit(1);
  }
}

// ── Express ────────────────────────────────────────────────────────────────
const app = express();
const PORT = process.env.PORT || 3000;

// Headers de segurança HTTP
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://sdk.mercadopago.com',
          'https://www.clarity.ms',
          'https://http2.mlstatic.com',
          'https://*.mercadolibre.com',
          'https://*.mlstatic.com',
        ],
        scriptSrcAttr: ["'unsafe-inline'"],
        styleSrc: [
          "'self'",
          "'unsafe-inline'",
          'https://fonts.googleapis.com',
          'https://http2.mlstatic.com',
        ],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
        connectSrc: [
          "'self'",
          'https://api.mercadopago.com',
          'https://viacep.com.br',
          'https://www.clarity.ms',
          'https://events.mercadopago.com',
          'https://*.mercadolibre.com',
          'https://*.mlstatic.com',
          'https://api.mercadolibre.com',
        ],
        frameSrc: [
          "'self'",
          'https://sdk.mercadopago.com',
          'https://http2.mlstatic.com',
          'https://*.mercadolibre.com',
          'https://*.mlstatic.com',
        ],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }),
);

// Railway usa proxy reverso — necessário para rate limit e IPs corretos
app.set('trust proxy', 1);

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

// Adiciona automaticamente a URL do Railway nas origens permitidas
const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : null;
if (railwayDomain && !allowedOrigins.includes(railwayDomain)) {
  allowedOrigins.push(railwayDomain);
}

app.use(
  cors({
    origin: (origin, cb) => {
      // Requests sem Origin (server-to-server, health checks, curl) são permitidos
      if (!origin) return cb(null, true);
      if (allowedOrigins.includes(origin)) return cb(null, true);
      cb(new Error(`CORS bloqueado: ${origin}`));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  }),
);

app.use(rateLimit({ windowMs: 60_000, max: 100, standardHeaders: true, legacyHeaders: false }));

// A5: Anti-CSRF — exige X-Requested-With em POSTs de API (exceto webhook, que vem do MP)
app.use('/api', (req, res, next) => {
  if (req.method === 'POST' && !req.path.startsWith('/mp/webhook')) {
    if (!req.headers['x-requested-with']) {
      return res.status(403).json({ error: 'Header X-Requested-With obrigatório.' });
    }
  }
  next();
});

// Webhook precisa do body raw e CORS específico
app.use(
  '/api/mp/webhook',
  cors({
    origin: true,
    methods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Signature', 'X-Request-Id'],
  }),
);
app.use('/api/mp/webhook', express.raw({ type: '*/*' }));
app.use(express.json({ limit: '50kb' }));

// ── Health ─────────────────────────────────────────────────────────────────
const notion = require('./notion');

app.get('/health', async (_req, res) => {
  try {
    await notion.listarPlanos();
    res.json({ ok: true, notion: 'ok', timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('Health check falhou:', err.message);
    res.status(503).json({ ok: false, error: 'Serviço indisponível' });
  }
});

// ── Rotas ─────────────────────────────────────────────────────────────────
app.use(configRouter);
app.use(planosRouter);
app.use(assinantesRouter);
app.use(checkoutRouter);
app.use(webhookRouter);
app.use(cuponsRouter);

// ── Arquivos estáticos (DEPOIS das rotas /api) ─────────────────────────────
app.use(express.static(path.join(__dirname, '../public')));

// Rotas explícitas para páginas HTML
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});
app.get('/carrinho', (_req, res) => {
  res.sendFile(path.join(__dirname, '../public/carrinho.html'));
});
app.get('/obrigado', (_req, res) => {
  res.sendFile(path.join(__dirname, '../public/obrigado.html'));
});

// ── 404 / Error ────────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));
app.use((err, _req, res, _next) => {
  console.error('Erro:', err.message);
  res.status(500).json({ error: 'Erro interno.' });
});

// ── Start ──────────────────────────────────────────────────────────────────
const server = app.listen(PORT, () => console.log(`✅ Faz&Conta backend na porta ${PORT}`));

function gracefulShutdown(signal) {
  console.log(`${signal} recebido, encerrando graciosamente...`);
  server.close(() => {
    console.log('Servidor encerrado.');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
