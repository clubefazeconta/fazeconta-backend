# Plano de Acao 2 — Faz&Conta Backend

Segunda rodada de auditoria de seguranca e qualidade, executada sobre o codigo resultante do Plano de Acao 1 (16 tarefas concluidas).
Tarefas ordenadas por prioridade (critica → baixa).

---

## TAREFA 17 — Corrigir CORS que bloqueia health checks e requests server-to-server

**Severidade:** CRITICA
**Arquivo:** `src/index.js` (linhas 56-59)

**Problema:**
O CORS atual rejeita qualquer request que nao possua header `Origin`:

```js
if (!origin) return cb(new Error('CORS bloqueado: origin ausente'));
```

Requests sem `Origin` incluem:
- Health checks do Railway e monitores de uptime
- Ferramentas como curl, Postman, scripts internos
- Integrações server-to-server
- O proprio `/health` quando acessado pelo orquestrador da plataforma

Na pratica, o Railway pode considerar o servico "unhealthy" e reinicia-lo em loop.

**O que fazer:**

1. Alterar o callback CORS para permitir requests sem `Origin`:
   ```js
   app.use(
     cors({
       origin: (origin, cb) => {
         // requests sem Origin (server-to-server, health checks, curl) sao permitidos
         if (!origin) return cb(null, true);
         if (allowedOrigins.includes(origin)) return cb(null, true);
         cb(new Error(`CORS bloqueado: ${origin}`));
       },
       methods: ['GET', 'POST', 'OPTIONS'],
       allowedHeaders: ['Content-Type', 'Authorization'],
     }),
   );
   ```

2. A seguranca continua garantida porque:
   - Browsers SEMPRE enviam `Origin` — o bloqueio de origens nao-autorizadas permanece
   - O webhook do MP ja tem seu proprio middleware CORS com `origin: true`
   - Requests server-to-server nao representam risco CORS (nao tem cookies/session do browser)

**Verificacao:** Apos corrigir, testar:
```bash
curl -s http://localhost:3000/health       # deve retornar { ok: true }
curl -s http://localhost:3000/api/planos   # deve retornar array de planos
```

---

## TAREFA 18 — Verificar resultado do express-validator nas rotas

**Severidade:** CRITICA
**Arquivos:** `src/routes/assinantes.js`, `src/routes/checkout.js`, `src/routes/cupons.js`

**Problema:**
Os middlewares de validacao (`validarAssinante`, `validarCheckout`, `validarCupom`) usam `express-validator` para definir regras, mas **nenhuma rota chama `validationResult(req)` para verificar se ha erros**. As validacoes rodam, populam um array de erros interno, mas o array nunca e consultado. A request continua normalmente mesmo com dados invalidos.

Exemplo: em `src/routes/assinantes.js`, `validarAssinante` define que email deve ser valido, mas o handler nunca checa:

```js
// ATUAL — validacao nunca verificada
router.post('/api/assinantes', validarAssinante, async (req, res) => {
  // req.body pode ter email invalido e o codigo segue normalmente
});
```

**O que fazer:**

1. Criar middleware reutilizavel em `src/utils/validate.js`:
   ```js
   const { validationResult } = require('express-validator');

   function handleValidationErrors(req, res, next) {
     const errors = validationResult(req);
     if (!errors.isEmpty()) {
       return res.status(400).json({
         error: 'Dados invalidos.',
         detalhes: errors.array().map(e => ({
           campo: e.path,
           mensagem: e.msg,
           valor: e.value,
         })),
       });
     }
     next();
   }

   module.exports = { handleValidationErrors };
   ```

2. Adicionar nas rotas, DEPOIS dos validators e ANTES do handler:
   ```js
   const { handleValidationErrors } = require('../utils/validate');

   // src/routes/assinantes.js
   router.post('/api/assinantes', validarAssinante, handleValidationErrors, async (req, res) => { ... });

   // src/routes/checkout.js
   router.post('/api/mp/checkout', limiterRestrito, validarCheckout, handleValidationErrors, async (req, res) => { ... });

   // src/routes/cupons.js
   router.post('/api/cupons/validar', limiterRestrito, validarCupom, handleValidationErrors, async (req, res) => { ... });
   router.post('/api/cupons/usar', limiterRestrito, validarCupom, handleValidationErrors, async (req, res) => { ... });
   ```

**Verificacao:**
```bash
# Deve retornar 400 com detalhes do erro
curl -X POST http://localhost:3000/api/assinantes \
  -H 'Content-Type: application/json' \
  -d '{"email": "nao-e-email", "plano": "xyz"}'
```

---

## TAREFA 19 — Proteger rota `/api/cupons/usar` contra abuso

**Severidade:** CRITICA
**Arquivo:** `src/routes/cupons.js` (linhas 38-48)

**Problema:**
A rota `POST /api/cupons/usar` e publica. Qualquer pessoa pode chamar repetidamente com um codigo de cupom valido e zerar os `Usos disponiveis` sem ter completado uma compra. Isso pode inutilizar cupons legitimos.

Hoje o cupom so deveria ser "usado" quando um pagamento e aprovado (no webhook), mas a rota publica permite bypass.

**O que fazer:**

Opcao A — Remover a rota publica (recomendado):
1. Remover `POST /api/cupons/usar` do `src/routes/cupons.js`
2. O cupom ja e consumido internamente pelo webhook em `src/services/webhook-processor.js` (linhas 34-36 e 76-80) quando o pagamento e aprovado
3. Remover tambem a chamada a `POST /api/cupons/usar` no `carrinho.html` (linha 1515) — o frontend nao precisa "usar" o cupom, apenas valida-lo

Opcao B — Proteger com token interno:
1. Criar um header `X-Internal-Token` com valor de `WEBHOOK_SECRET`
2. No handler, verificar: `if (req.headers['x-internal-token'] !== process.env.WEBHOOK_SECRET) return res.status(403).json({ error: 'Acesso negado.' })`
3. Chamar a rota apenas internamente (server-side)

**Verificacao:** Confirmar que apos remocao:
- Fluxo de cupom com desconto 100% (redirect direto) continua funcionando? Verificar `carrinho.html` linha 1513-1527 — o frontend chama `/api/cupons/usar` antes de redirecionar. Se a rota for removida, mover a logica de "usar cupom" para o backend (nova rota ou webhook handler para caso de total zero).

---

## TAREFA 20 — Validar `urlRetorno` contra open redirect

**Severidade:** CRITICA
**Arquivo:** `src/routes/checkout.js` (linhas 54-57, 84)

**Problema:**
O campo `urlRetorno` vem diretamente do `req.body` e e usado como base para `back_urls` do Mercado Pago:

```js
const base = urlRetorno || baseUrl();
```

Depois:
```js
back_urls: {
  success: `${base}/obrigado?status=aprovado&plano=${plano}`,
  failure: `${base}/carrinho?status=falha&plano=${plano}`,
}
```

Um atacante pode enviar `urlRetorno: "https://site-malicioso.com"` e o MP redirecionara o usuario para la apos o pagamento, potencialmente para phishing.

**O que fazer:**

Opcao A — Remover `urlRetorno` do body e usar apenas `baseUrl()` (mais simples e seguro):
```js
// src/routes/checkout.js
// Remover urlRetorno do destructuring do req.body
const base = baseUrl();
```

Opcao B — Validar contra whitelist:
```js
function getBase(urlRetorno) {
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);
  const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : null;
  if (railwayDomain) allowedOrigins.push(railwayDomain);

  if (urlRetorno && allowedOrigins.includes(urlRetorno)) return urlRetorno;
  return baseUrl(); // fallback seguro
}
```

**Frontend:** Em `carrinho.html` (linhas 1548 e 1645), o frontend envia `urlRetorno: window.location.origin`. Apos a correcao, o frontend pode continuar enviando (sera validado) ou simplesmente nao enviar (o backend usa baseUrl).

---

## TAREFA 21 — Adicionar headers de seguranca HTTP com Helmet

**Severidade:** CRITICA
**Arquivo:** `src/index.js`

**Problema:**
O servidor nao envia headers de seguranca HTTP. Sem eles:
- Paginas podem ser embedadas em iframes de terceiros (clickjacking)
- Browser pode adivinhar MIME types incorretamente (XSS via upload)
- Nao ha HSTS (downgrades HTTP em producao)
- Sem `X-Powered-By` removido, expoe que usa Express

**O que fazer:**

1. Instalar helmet:
   ```bash
   npm install helmet
   ```

2. Adicionar no `src/index.js`, **antes de todas as rotas**:
   ```js
   const helmet = require('helmet');

   // Logo apos criar o app
   app.use(helmet({
     contentSecurityPolicy: false,   // desabilitar CSP por enquanto (HTML inline)
     crossOriginEmbedderPolicy: false,
   }));
   ```

   Nota: `contentSecurityPolicy: false` e necessario porque os HTMLs usam scripts inline e carregam recursos externos (Google Fonts, Clarity, SDK MP). Uma CSP pode ser configurada depois com mais cuidado.

3. Headers que o helmet adiciona por padrao:
   - `X-Content-Type-Options: nosniff`
   - `X-Frame-Options: SAMEORIGIN` (previne clickjacking)
   - `X-XSS-Protection: 0` (browser legacy, desabilitado corretamente)
   - `Strict-Transport-Security` (HSTS)
   - Remove `X-Powered-By: Express`

**Verificacao:**
```bash
curl -I http://localhost:3000/health
# Verificar presenca dos headers de seguranca
```

---

## TAREFA 22 — Remover dependencia `mercadopago` nao utilizada

**Severidade:** CRITICA
**Arquivo:** `package.json` (linha 20)

**Problema:**
O pacote `"mercadopago": "^2.0.15"` esta declarado nas dependencias, mas **nao e importado em nenhum arquivo** do projeto. O `src/mp.js` usa `fetch` nativo para chamar a API do MP diretamente.

A dependencia esta adicionando ~500KB ao `node_modules` sem uso, e pode criar confusao para futuros desenvolvedores que pensem que o SDK esta sendo usado.

**O que fazer:**

1. Remover a dependencia:
   ```bash
   npm uninstall mercadopago
   ```

2. Verificar que nenhum import existe:
   ```bash
   grep -rn "require.*mercadopago" src/
   grep -rn "from.*mercadopago" src/
   ```
   Ambos devem retornar vazio.

---

## TAREFA 23 — Parsear body do webhook uma unica vez

**Severidade:** MEDIA
**Arquivo:** `src/routes/webhook.js` (linhas 26 e 49)

**Problema:**
O body do webhook e parseado duas vezes com `JSON.parse()`:

1. Na funcao `validarAssinaturaWebhook()` (linha 26):
   ```js
   const body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString() : JSON.stringify(raw));
   ```

2. No handler do POST (linha 49):
   ```js
   const body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString() : JSON.stringify(raw));
   ```

Alem do desperdicio de CPU, se o body nao for JSON valido, o `JSON.parse` na funcao de validacao lanca excecao sem try/catch, causando crash do handler.

**O que fazer:**

1. Parsear uma unica vez, antes da validacao, e passar o objeto adiante:

   ```js
   router.post('/api/mp/webhook', async (req, res) => {
     let body;
     try {
       const raw = req.body;
       body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString() : JSON.stringify(raw));
     } catch {
       return res.status(400).json({ error: 'Body invalido' });
     }

     if (!validarAssinaturaWebhook(req, body)) {
       console.error('Webhook MP: assinatura invalida');
       return res.status(401).json({ error: 'Assinatura invalida' });
     }

     res.sendStatus(200);
     // ...processar body...
   });
   ```

2. Alterar `validarAssinaturaWebhook` para receber `body` como parametro em vez de parsear internamente:
   ```js
   function validarAssinaturaWebhook(req, body) {
     const xSignature = req.headers['x-signature'];
     const xRequestId = req.headers['x-request-id'];
     if (!xSignature || !xRequestId) return false;

     const parts = {};
     xSignature.split(',').forEach((part) => {
       const [key, value] = part.trim().split('=');
       parts[key] = value;
     });

     const ts = parts['ts'];
     const hash = parts['v1'];
     if (!ts || !hash) return false;

     const dataId = body.data?.id;
     if (!dataId) return false;

     const manifest = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
     const expected = crypto
       .createHmac('sha256', process.env.WEBHOOK_SECRET)
       .update(manifest)
       .digest('hex');

     return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
   }
   ```

---

## TAREFA 24 — Adicionar timeout nas chamadas a APIs externas

**Severidade:** MEDIA
**Arquivos:** `src/mp.js`, `src/notion.js`

**Problema:**
As chamadas `fetch` para Mercado Pago e Notion nao possuem timeout. Se uma API ficar lenta ou congelada, o request do usuario fica pendurado indefinidamente, consumindo conexoes do servidor.

Em cenario de degradacao da API do Notion, o `/api/planos` e `/health` ficam sem resposta, e o Railway pode escalar containers sem necessidade.

**O que fazer:**

1. Criar helper de fetch com timeout em `src/utils/fetch-with-timeout.js`:
   ```js
   async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
     const controller = new AbortController();
     const timeout = setTimeout(() => controller.abort(), timeoutMs);
     try {
       const res = await fetch(url, { ...options, signal: controller.signal });
       return res;
     } finally {
       clearTimeout(timeout);
     }
   }

   module.exports = { fetchWithTimeout };
   ```

2. Substituir `fetch` por `fetchWithTimeout` em `src/mp.js`:
   ```js
   const { fetchWithTimeout } = require('./utils/fetch-with-timeout');

   async function mpPost(path, body) {
     const res = await fetchWithTimeout(`https://api.mercadopago.com${path}`, {
       method: 'POST',
       headers: {
         Authorization: `Bearer ${MP_TOKEN()}`,
         'Content-Type': 'application/json',
         'X-Idempotency-Key': crypto.randomUUID(),
       },
       body: JSON.stringify(body),
     }, 15000); // 15s para o MP
     // ...
   }
   ```

3. Para o Notion, o SDK `@notionhq/client` ja suporta timeout via config:
   ```js
   const notion = new Client({
     auth: process.env.NOTION_TOKEN,
     timeoutMs: 10000,
   });
   ```

---

## TAREFA 25 — Usar `crypto.randomUUID()` para Idempotency-Key do MP

**Severidade:** MEDIA
**Arquivo:** `src/mp.js` (linha 12)

**Problema:**
A idempotency key usa `Math.random()` que nao e criptograficamente seguro:

```js
'X-Idempotency-Key': `${Date.now()}-${Math.random()}`
```

Embora o risco real seja baixo (colisao improvavel), e boa pratica usar UUIDs criptograficos para chaves de idempotencia.

**O que fazer:**

1. Adicionar import do crypto no topo do arquivo:
   ```js
   const crypto = require('crypto');
   ```

2. Substituir a geracao da key:
   ```js
   'X-Idempotency-Key': crypto.randomUUID()
   ```

---

## TAREFA 26 — Logar divergencia entre total do frontend e total calculado

**Severidade:** MEDIA
**Arquivo:** `src/routes/checkout.js`

**Problema:**
O backend corretamente recalcula o total (tarefa 2 do plano 1), mas nao registra quando o valor enviado pelo frontend diverge do calculado. Essa informacao seria util para detectar tentativas de manipulacao de preco ou bugs no frontend.

**O que fazer:**

1. No handler `POST /api/mp/checkout`, apos calcular o total, comparar com o valor do body (se enviado):
   ```js
   const { total, desconto } = await calcularTotalBackend({ plano, adultos, criancas, cupom });

   // Logar divergencia para auditoria
   if (req.body.total !== undefined) {
     const totalCliente = parseFloat(req.body.total);
     if (Math.abs(totalCliente - total) > 0.01) {
       console.warn(
         `[AUDITORIA] Divergencia de total: ` +
         `cliente=${totalCliente} backend=${total} ` +
         `email=${payerEmail} plano=${plano}`
       );
     }
   }
   ```

---

## TAREFA 27 — Remover rota fantasma `/api/website` do frontend

**Severidade:** MEDIA
**Arquivo:** `public/index.html` (linhas 1708-1732)

**Problema:**
O `index.html` faz um `fetch('/api/website')` para carregar imagens dinamicas:

```js
const r = await fetch('/api/website');
if (!r.ok) return;
const imgs = await r.json();
```

Essa rota **nao existe** em nenhum arquivo do backend. O `catch` vazio silencia o erro, mas o request retorna 404 inutilmente em cada visita a pagina.

**O que fazer:**

Opcao A — Criar a rota (se as imagens devem ser dinamicas):
1. Criar `src/routes/website.js` que retorna URLs de imagens de uma database do Notion
2. Registrar no `index.js`

Opcao B — Remover o codigo morto (mais simples):
1. Remover o bloco `<script>` das linhas 1706-1733 do `index.html`
2. Se as imagens devem ser estaticas, referenciar diretamente nos `src` das tags `<img>`

---

## TAREFA 28 — Extrair imagens base64 dos HTMLs para arquivos separados

**Severidade:** MEDIA
**Arquivos:** `public/index.html`, `public/carrinho.html`

**Problema:**
Imagens grandes estao embedadas inline como base64 nos HTMLs. O `index.html` tem ~2400 linhas, com grande parte sendo dados de imagem. Consequencias:
- HTML de ~300KB+ por pagina (sem cache separado de imagens)
- Browser nao pode cachear imagens independentemente do HTML
- Tempo de renderizacao inicial (TTFB) prejudicado
- Dificuldade de manutencao e edicao do HTML

**O que fazer:**

1. Criar diretorio `public/img/`
2. Extrair cada imagem base64 para um arquivo `.png` ou `.webp`:
   ```bash
   mkdir -p public/img
   # Para cada imagem, decodificar o base64 e salvar
   # Exemplo com Node.js:
   # node -e "fs.writeFileSync('public/img/logo.png', Buffer.from(BASE64_STRING, 'base64'))"
   ```
3. Substituir os `src="data:image/png;base64,..."` por `src="/img/logo.png"`
4. Converter para WebP para reducao adicional de tamanho:
   ```bash
   # Se cwebp estiver disponivel:
   cwebp public/img/hero.png -o public/img/hero.webp -q 80
   ```

**Imagens identificadas:**
- Logo nav (carrinho + index): ~2KB base64
- Hero image (index): ~125KB base64
- Familia (index, section familia): ~95KB base64
- Logo footer (index): ~20KB base64

---

## TAREFA 29 — Nao expor mensagem de erro interna no health check

**Severidade:** BAIXA
**Arquivo:** `src/index.js` (linha 88)

**Problema:**
Quando o health check falha, o `err.message` e exposto na resposta:

```js
res.status(503).json({ ok: false, error: err.message });
```

O `err.message` pode conter informacoes internas como paths do servidor, IDs de databases, ou mensagens de erro do SDK do Notion que revelam detalhes da infraestrutura.

**O que fazer:**

```js
app.get('/health', async (_req, res) => {
  try {
    await notion.listarPlanos();
    res.json({ ok: true, notion: 'ok', timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('Health check falhou:', err.message);
    res.status(503).json({ ok: false, error: 'Servico indisponivel' });
  }
});
```

Logar o erro real no console (para diagnostico) mas retornar mensagem generica ao cliente.

---

## TAREFA 30 — Adicionar handler `SIGINT` para desenvolvimento

**Severidade:** BAIXA
**Arquivo:** `src/index.js`

**Problema:**
O `SIGTERM` tem handler para graceful shutdown, mas `SIGINT` (Ctrl+C no terminal) nao. Em desenvolvimento com `nodemon`, pressionar Ctrl+C mata o processo abruptamente sem fechar conexoes.

**O que fazer:**

Adicionar logo apos o handler de SIGTERM:
```js
process.on('SIGINT', () => {
  console.log('SIGINT recebido, encerrando...');
  server.close(() => {
    console.log('Servidor encerrado.');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000);
});
```

Ou reutilizar a mesma funcao:
```js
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
```

---

## TAREFA 31 — Implementar logging estruturado

**Severidade:** BAIXA

**Problema:**
O projeto usa `console.log/error/warn` para logging. Em producao, isso dificulta:
- Filtragem por nivel de severidade
- Busca estruturada em ferramentas de observabilidade
- Correlacao de logs por request ID
- Integracao com servicos como Datadog, CloudWatch, Loki

**O que fazer:**

1. Instalar pino (logger JSON leve para Node.js):
   ```bash
   npm install pino
   ```

2. Criar `src/utils/logger.js`:
   ```js
   const pino = require('pino');

   const logger = pino({
     level: process.env.LOG_LEVEL || 'info',
     transport: process.env.NODE_ENV !== 'production'
       ? { target: 'pino-pretty', options: { colorize: true } }
       : undefined,
   });

   module.exports = logger;
   ```

3. Substituir `console.log` por `logger.info`, `console.error` por `logger.error`, etc.

**Nota:** Esta tarefa e de backlog. O `console.log` funciona para o estagio atual do projeto. Implementar quando o volume de logs justificar observabilidade estruturada.

---

## TAREFA 32 — Sanitizar dados do Notion antes de usar em `innerHTML`

**Severidade:** BAIXA
**Arquivos:** `public/carrinho.html`, `public/index.html`

**Problema:**
O frontend usa `innerHTML` para renderizar dados que vem da API (nomes de planos, descricoes de cupons):

```js
document.getElementById('resumo-linhas').innerHTML = linhas.join('');
document.getElementById('avisos-membros').innerHTML = avisos.join('');
```

Atualmente os dados vem de variaveis controladas pelo codigo. Porem, se nomes de planos ou descricoes de cupons forem editados no Notion com HTML malicioso (ex: `<img onerror=alert(1)>`), haveria XSS refletido.

**O que fazer:**

1. Criar funcao de escape no frontend:
   ```js
   function esc(str) {
     const el = document.createElement('span');
     el.textContent = str;
     return el.innerHTML;
   }
   ```

2. Usar `esc()` ao interpolar dados da API no innerHTML:
   ```js
   linhas.push(`<div class="resumo-linha">
     <span class="resumo-item">${esc(NOMES[plano])}</span>
     <span class="resumo-val">R$ ${precoBase.toFixed(2).replace('.', ',')}</span>
   </div>`);
   ```

3. Alternativamente, sanitizar no backend antes de retornar (em `src/notion.js`, strip HTML tags dos campos texto).

---

## TAREFA 33 — Documentar consistencia do campo "Desconto %" no Notion

**Severidade:** BAIXA
**Arquivos:** `src/routes/checkout.js` (linha 40), `src/routes/cupons.js` (linha 23)

**Problema:**
O calculo de desconto assume que o campo `Desconto %` no Notion contem o percentual inteiro (ex: `10` para 10%):

```js
desconto = Math.round(subtotal * descontoPct) / 100;
```

Se alguem salvar como fracao (ex: `0.10` para 10%), o desconto sera ~0. Nao ha validacao.

**O que fazer:**

1. Adicionar validacao/normalizacao no backend:
   ```js
   let descontoPct = cupomData.properties['Desconto %']?.number || 0;
   // Normalizar: se o valor e menor que 1, provavelmente e fracao
   if (descontoPct > 0 && descontoPct < 1) {
     descontoPct = descontoPct * 100;
   }
   ```

2. Documentar no README a convencao: "O campo 'Desconto %' deve conter o valor percentual inteiro (ex: 10 para 10% de desconto, NAO 0.10)."

---

## Resumo

| # | Tarefa | Severidade | Status |
|---|--------|-----------|--------|
| 17 | Corrigir CORS para health checks | Critica | Pendente |
| 18 | Verificar `validationResult` nos validators | Critica | Pendente |
| 19 | Proteger `/api/cupons/usar` contra abuso | Critica | Pendente |
| 20 | Validar `urlRetorno` contra open redirect | Critica | Pendente |
| 21 | Adicionar Helmet (headers de seguranca) | Critica | Pendente |
| 22 | Remover dependencia `mercadopago` nao usada | Critica | Pendente |
| 23 | Parsear body do webhook uma unica vez | Media | Pendente |
| 24 | Timeout nas chamadas a APIs externas | Media | Pendente |
| 25 | `crypto.randomUUID()` para Idempotency-Key | Media | Pendente |
| 26 | Logar divergencia total frontend vs backend | Media | Pendente |
| 27 | Remover rota fantasma `/api/website` | Media | Pendente |
| 28 | Extrair imagens base64 para arquivos | Media | Pendente |
| 29 | Nao expor erro interno no health check | Baixa | Pendente |
| 30 | Handler `SIGINT` para desenvolvimento | Baixa | Pendente |
| 31 | Logging estruturado (pino) | Baixa | Pendente |
| 32 | Sanitizar dados do Notion antes de innerHTML | Baixa | Pendente |
| 33 | Documentar convencao "Desconto %" | Baixa | Pendente |

**Total:** 0/17 tarefas concluidas

### Prioridade de execucao recomendada:
1. Tarefas 17-22 (criticas) — corrigir antes de ir para producao
2. Tarefas 23-28 (medias) — corrigir na proxima sprint
3. Tarefas 29-33 (baixas) — backlog / melhoria continua
