# Plano de Ação — Faz&Conta Backend

Plano gerado a partir da análise de segurança e qualidade do projeto.
Tarefas ordenadas por prioridade (crítico → baixo).

---

## TAREFA 1 — Validar assinatura do webhook do Mercado Pago ✅

**Severidade:** CRITICA
**Arquivo:** `src/index.js` (linhas 148-182)

**Problema:**
O endpoint `/api/mp/webhook` aceita qualquer POST sem verificar a autenticidade da requisição. Um atacante pode forjar uma notificação de pagamento aprovado e ativar assinantes sem pagar. O `.env.example` define `WEBHOOK_SECRET`, mas ele nunca é utilizado no código.

**O que fazer:**
1. Extrair os headers `x-signature` e `x-request-id` da requisição recebida.
2. Montar a string de validação no formato `id={data.id};request-id={x-request-id};ts={ts}` (onde `ts` vem do campo `ts` dentro do header `x-signature`).
3. Gerar um HMAC-SHA256 usando o `WEBHOOK_SECRET` como chave e comparar com o hash recebido no header `x-signature`.
4. Se a assinatura não bater, retornar `401` e **não processar** a notificação.
5. Adicionar `WEBHOOK_SECRET` ao array `REQUIRED_ENV`.

**Exemplo de implementação:**
```js
const crypto = require('crypto');

function validarAssinaturaWebhook(req) {
  const xSignature = req.headers['x-signature'];
  const xRequestId = req.headers['x-request-id'];
  if (!xSignature || !xRequestId) return false;

  const parts = {};
  xSignature.split(',').forEach(part => {
    const [key, value] = part.trim().split('=');
    parts[key] = value;
  });

  const ts = parts['ts'];
  const hash = parts['v1'];
  if (!ts || !hash) return false;

  const raw = req.body;
  const body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString() : JSON.stringify(raw));
  const dataId = body.data?.id;

  const manifest = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
  const expected = crypto.createHmac('sha256', process.env.WEBHOOK_SECRET)
    .update(manifest)
    .digest('hex');

  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
}
```

**Referência:** https://www.mercadopago.com.br/developers/pt/docs/your-integrations/notifications/webhooks#verificarsignature

**Status:** ✅ CONCLUÍDO
- Adicionado `crypto` aos imports
- Adicionado `WEBHOOK_SECRET` ao `REQUIRED_ENV`
- Criada função `validarAssinaturaWebhook()` com HMAC-SHA256
- Webhook agora retorna 401 se a assinatura não bater

---

## TAREFA 2 — Recalcular o valor total no backend (checkout) ✅

**Severidade:** CRITICA
**Arquivo:** `src/index.js` (linhas 92-146)

**Problema:**
O campo `total` é enviado pelo frontend e repassado diretamente ao Mercado Pago. Um atacante pode enviar `total: 0.01` via curl/Postman e pagar centavos por um plano de R$169.

**O que fazer:**
1. No handler `POST /api/mp/checkout`, ignorar o `total` do body.
2. Recalcular o valor no backend:
   - Buscar o preço base do plano a partir da lista de planos (ou de uma constante confiável no servidor).
   - Calcular extras: `Math.max(0, (adultos + criancas) - 2) * 30`.
   - Calcular frete a partir da tabela do servidor.
   - Se cupom informado, buscar no Notion e aplicar o desconto real.
   - `totalCalculado = precoBase + valorExtras - desconto + frete`.
3. Usar `totalCalculado` em vez de `req.body.total` em todas as chamadas ao MP.
4. Se `totalCalculado` divergir do `total` informado pelo frontend, logar um warning (possível tentativa de fraude).

**Campos necessários do frontend:** `plano`, `adultos`, `criancas`, `cupom`, `payerEmail`. Remover `total` da interface.

**Status:** ✅ CONCLUÍDO
- Criada função `calcularTotalBackend()` que recalcula o valor com base em plano, membros e cupom
- Removido `total` e `desconto_pct` do body do checkout
- Handler usa o total calculado pelo backend
- Adicionado `desconto` ao metadata das chamadas ao MP

---

## TAREFA 3 — Criar endpoint `/api/config` e remover chave hardcoded do HTML ✅

**Severidade:** CRITICA
**Arquivos:** `src/index.js`, `public/carrinho.html` (linha 314)

**Problema:**
A chave pública do Mercado Pago (`APP_USR-9f52ab82-...`) está hardcoded no `carrinho.html`. O comentário diz "substituída pelo backend via /api/config", mas essa rota não existe. Dificulta rotação de chaves e separa ambientes.

**O que fazer:**
1. Adicionar variável `MP_PUBLIC_KEY` ao `.env.example` e ao `REQUIRED_ENV`.
2. Criar a rota no `index.js`:
   ```js
   app.get('/api/config', (_req, res) => {
     res.json({ mp_public_key: process.env.MP_PUBLIC_KEY });
   });
   ```
3. No `carrinho.html`, substituir o hardcode por uma chamada ao endpoint:
   ```js
   // Remover: window.MP_PUBLIC_KEY = 'APP_USR-...';
   (async () => {
     const r = await fetch('/api/config');
     const d = await r.json();
     window.MP_PUBLIC_KEY = d.mp_public_key;
   })();
   ```
4. Garantir que o Bricks só seja inicializado após a public key estar carregada.

**Status:** ✅ CONCLUÍDO
- Adicionado `MP_PUBLIC_KEY` e `ALLOWED_ORIGINS` ao `REQUIRED_ENV`
- Criada rota `GET /api/config` que retorna a public key
- Removido hardcode do `carrinho.html`, agora carrega dinamicamente via fetch
- Atualizado `.env.example` com placeholders para IDs do Notion e `MP_PUBLIC_KEY`

---

## TAREFA 4 — Tornar CORS restritivo por padrão ✅

**Severidade:** ALTA
**Arquivo:** `src/index.js` (linhas 30-48)

**Problema:**
Se `ALLOWED_ORIGINS` não estiver definida, o CORS aceita qualquer origem. Requests sem header `Origin` (curl, Postman, server-to-server) também são sempre permitidos.

**O que fazer:**
1. Adicionar `ALLOWED_ORIGINS` ao array `REQUIRED_ENV` — o app não sobe sem ela.
2. Remover a condição `allowedOrigins.length === 0` que permite tudo:
   ```js
   // ANTES
   if (allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return cb(null, true);

   // DEPOIS
   if (allowedOrigins.includes(origin)) return cb(null, true);
   ```
3. Para requests sem origin (webhook do MP), criar exceção específica apenas na rota `/api/mp/webhook` usando um middleware dedicado, em vez de abrir o CORS globalmente.

**Status:** ✅ CONCLUÍDO
- `ALLOWED_ORIGINS` já adicionado ao `REQUIRED_ENV` na tarefa 3
- Removida condição que permitia tudo quando origin ausente
- Agora rejeita requests sem origin (retorna erro de CORS)
- Criado middleware CORS específico para `/api/mp/webhook` que permite requests sem origin e headers necessários para validação

---

## TAREFA 5 — Extrair fetch inline do webhook para `mp.js` ✅

**Severidade:** MEDIA
**Arquivos:** `src/index.js` (linhas 282-285), `src/mp.js`

**Problema:**
No processador `processarCobrancaRecorrente()`, a chamada à API do MP para buscar detalhes de uma cobrança (`/authorized_payments/{id}`) está feita diretamente com `fetch`, sem usar o wrapper `mp.js`. Isso quebra a abstração e duplica a lógica de autenticação.

**O que fazer:**
1. Criar função em `mp.js`:
   ```js
   async function buscarCobrancaRecorrente(invoiceId) {
     return mpGet(`/authorized_payments/${invoiceId}`);
   }
   ```
2. Exportar a nova função no `module.exports`.
3. Substituir o fetch inline em `index.js`:
   ```js
   // ANTES
   const res = await fetch(`https://api.mercadopago.com/authorized_payments/${invoiceId}`, {
     headers: { Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}` },
   });
   const invoice = await res.json();

   // DEPOIS
   const invoice = await mp.buscarCobrancaRecorrente(invoiceId);
   ```

**Status:** ✅ CONCLUÍDO
- Criada função `buscarCobrancaRecorrente()` em `mp.js`
- Exportada no `module.exports`
- Substituído fetch inline por chamada ao wrapper
- Mantém abstração consistente com outras chamadas ao MP

---

## TAREFA 6 — Remover duplicação de `buscarCEP()` no carrinho ✅

**Severidade:** MEDIA
**Arquivo:** `public/carrinho.html` (linhas 594-607 e 796-809)

**Problema:**
A função `buscarCEP()` está definida duas vezes no mesmo arquivo. A segunda definição sobrescreve a primeira silenciosamente.

**O que fazer:**
1. Remover a segunda definição (linhas 796-809).
2. Manter apenas a primeira (linhas 594-607), que já cobre o mesmo comportamento.

**Status:** ✅ CONCLUÍDO
- Removida a segunda definição de `buscarCEP()` (linhas 796-809)
- Mantida apenas a primeira definição (linhas 594-607)

---

## TAREFA 7 — Adicionar linting e formatting ao projeto ✅

**Severidade:** MEDIA

**Problema:**
Não existe `.eslintrc`, `.prettierrc`, nem nenhum tooling de qualidade configurado. Sem padrão consistente o código pode degradar ao longo do tempo.

**O que fazer:**
1. Instalar dependências:
   ```bash
   npm install --save-dev eslint prettier eslint-config-prettier
   ```
2. Criar `.eslintrc.json`:
   ```json
   {
     "env": { "node": true, "es2022": true },
     "parserOptions": { "ecmaVersion": 2022 },
     "extends": ["eslint:recommended", "prettier"],
     "rules": {
       "no-unused-vars": ["warn", { "argsIgnorePattern": "^_" }],
       "no-console": "off"
     }
   }
   ```
3. Criar `.prettierrc`:
   ```json
   { "singleQuote": true, "trailingComma": "all", "printWidth": 100 }
   ```
4. Adicionar scripts ao `package.json`:
   ```json
   "lint": "eslint src/",
   "lint:fix": "eslint src/ --fix",
   "format": "prettier --write src/ public/"
   ```
5. Executar `npm run lint:fix` e `npm run format` para aplicar no código existente.

**Status:** ✅ CONCLUÍDO
- Instaladas dependências eslint, prettier, eslint-config-prettier
- Criado `.eslintrc.json` com regras para Node.js ES2022
- Criado `.prettierrc` com configuração de formatação
- Adicionados scripts `lint`, `lint:fix` e `format` ao `package.json`

---

## TAREFA 8 — Separar rotas e serviços em módulos ✅

**Severidade:** MEDIA
**Arquivo:** `src/index.js` (369 linhas)

**Problema:**
O `index.js` acumula setup do Express, definição de todas as rotas, processadores de webhook, sanitização e funções auxiliares. Viola responsabilidade única e dificulta manutenção.

**O que fazer:**
1. Criar a seguinte estrutura:
   ```
   src/
     index.js              → setup do Express, middleware, import de rotas, listen
     routes/
       planos.js           → GET /api/planos
       assinantes.js       → POST /api/assinantes
       checkout.js         → POST /api/mp/checkout
       webhook.js          → POST /api/mp/webhook
       cupons.js           → POST /api/cupons/validar, /api/cupons/usar
       config.js           → GET /api/config
     services/
       webhook-processor.js → processarPagamentoUnico, processarCobrancaRecorrente, processarStatusAssinatura
     utils/
       sanitize.js          → sanitizarAssinante, trunc
     notion.js              → (manter como está)
     mp.js                  → (manter + adicionar buscarCobrancaRecorrente)
   ```
2. Cada arquivo de rota exporta um `express.Router()`.
3. O `index.js` faz `app.use('/api/planos', require('./routes/planos'))` etc.
4. Mover os processadores de webhook para `services/webhook-processor.js`.
5. Mover `sanitizarAssinante()` e `trunc()` para `utils/sanitize.js`.

**Status:** ✅ CONCLUÍDO
- Criada estrutura de diretórios `routes/`, `services/`, `utils/`
- Criados arquivos de rota: `config.js`, `planos.js`, `assinantes.js`, `checkout.js`, `webhook.js`, `cupons.js`
- Criado `services/webhook-processor.js` com processadores de webhook
- Criado `utils/sanitize.js` com funções de sanitização
- Reescrito `index.js` para usar os novos módulos (reduzido de 369 para 119 linhas)
- Cada rota agora tem seu próprio arquivo com responsabilidade única

---

## TAREFA 9 — Adicionar validação de input com biblioteca ✅

**Severidade:** MEDIA

**Problema:**
A validação de input é feita manualmente com `if/else` dispersos nas rotas. Não existe validação de tipos, formatos de email, CPF, etc. no backend (apenas truncamento).

**O que fazer:**
1. Instalar `express-validator` ou `zod`:
   ```bash
   npm install express-validator
   ```
2. Criar schemas de validação para cada rota:
   - `/api/assinantes`: email (formato válido), nome (string 1-100), whats (string 1-20), cpf (11 dígitos), plano (enum: exp, men, anu)
   - `/api/mp/checkout`: plano (enum), payerEmail (email válido), adultos (int 1-4), criancas (int 1-4), cardToken (string, obrigatório se men/anu)
   - `/api/cupons/validar`: codigo (string 1-50, uppercase)
3. Aplicar como middleware nas rotas.
4. Retornar erros de validação estruturados (array de campos inválidos).

**Status:** ✅ CONCLUÍDO
- Instalado `express-validator`
- Adicionado middleware de validação em `/api/assinantes`: email, whats, cpf, plano
- Adicionado middleware de validação em `/api/mp/checkout`: plano, payerEmail, adultos, criancas, cardToken
- Adicionado middleware de validação em `/api/cupons/validar` e `/api/cupons/usar`: codigo

---

## TAREFA 10 — Adicionar TTL/invalidação ao cache de planos MP ✅

**Severidade:** MEDIA
**Arquivo:** `src/mp.js` (linhas 89-110)

**Problema:**
O `_planCache` guarda planos do MP em memória indefinidamente. Se o preço mudar, o cache antigo será usado até o próximo restart. Não há mecanismo de invalidação.

**O que fazer:**
1. Adicionar timestamp ao cache:
   ```js
   const CACHE_TTL = 30 * 60 * 1000; // 30 minutos

   async function garantirPlanoMP({ plano, total, nomePlano, base }) {
     const cached = _planCache[plano];
     if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.data;

     const planData = await mpPost('/preapproval_plan', { ... });
     _planCache[plano] = { data: planData, ts: Date.now() };
     return planData;
   }
   ```
2. Considerar invalidar quando o preço do plano mudar (comparar `total` com o valor cacheado).

**Status:** ✅ CONCLUÍDO
- Adicionado `CACHE_TTL` de 30 minutos
- Cache agora armazena `{ data, ts }` com timestamp
- Função verifica se o cache expirou antes de reutilizar
- Após TTL, o plano é recriado no MP

---

## TAREFA 11 — Mover planos para fonte configurável ✅

**Severidade:** MEDIA
**Arquivo:** `src/notion.js` (linhas 145-151)

**Problema:**
Os planos e preços estão hardcoded como array estático na função `listarPlanos()`. Qualquer alteração de preço ou adição de plano exige alteração de código e redeploy.

**O que fazer:**
Opção A — **Variáveis de ambiente** (mais simples):
```
PLANOS='[{"codigo":"exp","nome":"Box Experiência","preco":199.80,"frete":8},...]'
```

Opção B — **Database no Notion** (mais flexível):
1. Criar uma database "Planos" no Notion com colunas: Código, Nome, Preço, Preço Promo, Frete, Frete Grátis, Ativo.
2. Adicionar `NOTION_DB_PLANOS` ao `.env`.
3. Implementar `listarPlanos()` consultando essa database.
4. Aplicar cache com TTL de 5 minutos para não sobrecarregar a API do Notion.

**Status:** ✅ CONCLUÍDO
- Adicionado `PLANOS` ao `.env.example` com JSON array dos planos
- Atualizado `listarPlanos()` para ler da variável de ambiente se definida
- Mantém valores padrão caso a variável não esteja definida ou tenha erro de parsing
- Alteração de preços agora pode ser feita via variável de ambiente sem alterar código

---

## TAREFA 12 — Sanitizar IDs do Notion no `.env.example` e `README.md` ✅

**Severidade:** BAIXA
**Arquivos:** `.env.example`, `README.md`

**Problema:**
Os IDs reais dos databases do Notion estão visíveis no repositório. Sem o token não são acessíveis, mas é informação interna desnecessariamente exposta.

**O que fazer:**
1. No `.env.example`, substituir por placeholders:
   ```
   NOTION_DB_ASSINANTES=coloque-o-id-do-database-aqui
   NOTION_DB_PAGAMENTOS=coloque-o-id-do-database-aqui
   NOTION_DB_CUPONS=coloque-o-id-do-database-aqui
   ```
2. No `README.md`, usar a mesma abordagem:
   ```
   NOTION_DB_ASSINANTES=<id-do-database>
   ```

**Status:** ✅ CONCLUÍDO
- `.env.example` já atualizado na tarefa 3 com placeholders
- `README.md` atualizado com placeholders para IDs do Notion
- Adicionadas também as novas variáveis `MP_PUBLIC_KEY`, `WEBHOOK_SECRET` e `PLANOS` à documentação

---

## TAREFA 13 — Corrigir 404 handler inalcançável ✅

**Severidade:** BAIXA
**Arquivo:** `src/index.js` (linhas 232-241)

**Problema:**
A rota catch-all `app.get('*')` (linha 232) captura todo GET antes que o 404 handler (linha 237) seja alcançado. Na prática, qualquer rota GET inexistente retorna o `index.html` em vez de 404.

**O que fazer:**
Se o comportamento de SPA (servir index.html para qualquer rota) é intencional, remover o 404 handler inútil. Se não é intencional:
1. Remover o catch-all `app.get('*')`.
2. Definir rotas explícitas para cada página HTML servida (ex: `/`, `/carrinho`, `/obrigado`).
3. Deixar o 404 handler responder para rotas não mapeadas.

**Status:** ✅ CONCLUÍDO
- Removido catch-all `app.get('*')`
- Adicionadas rotas explícitas para `/` e `/carrinho`
- 404 handler agora responde para rotas não mapeadas
- Rotas da API continuam funcionando normalmente

---

## TAREFA 14 — Adicionar graceful shutdown ✅

**Severidade:** BAIXA
**Arquivo:** `src/index.js`

**Problema:**
Sem handler de `SIGTERM`, o processo é encerrado abruptamente em deploys no Railway, podendo cortar requisições em andamento (especialmente webhooks).

**O que fazer:**
```js
const server = app.listen(PORT, () => console.log(`Faz&Conta backend na porta ${PORT}`));

process.on('SIGTERM', () => {
  console.log('SIGTERM recebido, encerrando graciosamente...');
  server.close(() => {
    console.log('Servidor encerrado.');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000); // força após 10s
});
```

**Status:** ✅ CONCLUÍDO (implementado na tarefa 8)
- Adicionado handler `SIGTERM` no `index.js`
- Servidor fecha graciosamente antes de encerrar o processo
- Timeout de 10 segundos para forçar encerramento se travar

---

## TAREFA 15 — Melhorar health check ✅

**Severidade:** BAIXA
**Arquivo:** `src/index.js` (linha 58)

**Problema:**
O `/health` retorna `{ ok: true }` sem verificar se as integrações (Notion, MP) estão acessíveis. Em caso de falha de credencial ou rate limit, o health check continua verde.

**O que fazer:**
```js
app.get('/health', async (_req, res) => {
  try {
    // Testa conexão com o Notion
    await notion.buscarCupom('__HEALTH_CHECK__');
    res.json({ ok: true, notion: 'ok', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({ ok: false, error: err.message });
  }
});
```

**Status:** ✅ CONCLUÍDO
- Health check agora verifica conexão com o Notion chamando `listarPlanos()`
- Retorna `notion: 'ok'` e timestamp quando sucesso
- Retorna 503 com erro quando falha
- Permite detectar problemas de credencial ou conectividade

---

## Resumo

| # | Tarefa | Severidade | Status |
|---|--------|-----------|--------|
| 1 | Validar assinatura do webhook MP | Critica | ✅ Concluído |
| 2 | Recalcular total no backend | Critica | ✅ Concluído |
| 3 | Criar `/api/config` e remover chave hardcoded | Critica | ✅ Concluído |
| 4 | Tornar CORS restritivo | Alta | ✅ Concluído |
| 5 | Extrair fetch inline para `mp.js` | Media | ✅ Concluído |
| 6 | Remover `buscarCEP()` duplicada | Media | ✅ Concluído |
| 7 | Adicionar linting/formatting | Media | ✅ Concluído |
| 8 | Separar rotas e serviços em módulos | Media | ✅ Concluído |
| 9 | Adicionar validação de input | Media | ✅ Concluído |
| 10 | TTL no cache de planos MP | Media | ✅ Concluído |
| 11 | Mover planos para fonte configurável | Media | ✅ Concluído |
| 12 | Sanitizar IDs do Notion nos exemplos | Baixa | ✅ Concluído |
| 13 | Corrigir 404 handler inalcançável | Baixa | ✅ Concluído |
| 14 | Adicionar graceful shutdown | Baixa | ✅ Concluído |
| 15 | Melhorar health check | Baixa | ✅ Concluído |

**Total:** 15/15 tarefas concluídas (100%)

---

## Mudanças Arquiteturais Principais

### Nova Estrutura de Diretórios
```
src/
  index.js              → 119 linhas (antes 369)
  routes/
    config.js           → GET /api/config
    planos.js           → GET /api/planos
    assinantes.js       → POST /api/assinantes
    checkout.js         → POST /api/mp/checkout
    webhook.js          → POST /api/mp/webhook
    cupons.js           → POST /api/cupons/validar, /api/cupons/usar
  services/
    webhook-processor.js → processarPagamentoUnico, processarCobrancaRecorrente, processarStatusAssinatura
  utils/
    sanitize.js          → sanitizarAssinante, trunc
  notion.js              → atualizado com PLANOS de env
  mp.js                  → adicionado buscarCobrancaRecorrente e TTL no cache
```

### Novas Variáveis de Ambiente
- `WEBHOOK_SECRET` — agora obrigatório, usado para validar assinatura do webhook
- `ALLOWED_ORIGINS` — agora obrigatório, CORS restritivo
- `MP_PUBLIC_KEY` — agora obrigatório, chave pública do MP carregada dinamicamente
- `PLANOS` — opcional, permite configurar planos via JSON

### Dependências Adicionadas
- `express-validator` — validação de input
- `eslint`, `prettier`, `eslint-config-prettier` — linting e formatting

### Melhorias de Segurança
- Webhook agora valida assinatura HMAC-SHA256 do Mercado Pago
- Valor total recalculado no backend (não confia no frontend)
- CORS agora é restritivo por padrão
- Chave pública do MP não está mais hardcoded no HTML

### Melhorias de Qualidade
- Código organizado em módulos com responsabilidade única
- Validação de input estruturada com express-validator
- Cache de planos MP com TTL de 30 minutos
- Planos configuráveis via variável de ambiente
- Health check verifica conectividade com o Notion
- Graceful shutdown implementado
- Linting e formatting configurados

---

## TAREFA 16 — Migrar planos para database do Notion ✅

**Severidade:** MÉDIA
**Arquivos:** `src/notion.js`, `.env.example`, `README.md`

**Problema:**
Os planos eram configurados via variável de ambiente `PLANOS` (JSON array), o que é difícil de manter e editar. A preferência do usuário é gerenciar os planos diretamente no Notion, como os outros dados.

**O que fazer:**
1. Adicionar `NOTION_DB_PLANOS` ao objeto `DB` em `notion.js`
2. Atualizar `listarPlanos()` para consultar a database do Notion em vez de ler `process.env.PLANOS`
3. Manter fallback para planos hardcoded caso a database não esteja configurada ou dê erro
4. Suportar variações de nomes de propriedades (com/sem acento, em português/inglês)
5. Remover `PLANOS` de `.env.example` e `README.md`
6. Adicionar `NOTION_DB_PLANOS` a `.env.example` e `README.md`
7. Documentar a estrutura esperada da database de planos no README

**Estrutura esperada da database de planos:**
- `Codigo` (Title): Código do plano (ex: exp, men, anu)
- `Nome` (Text): Nome do plano (ex: Box Experiência)
- `Preco` (Number): Preço do plano
- `Preço promocional` (Number, opcional): Preço promocional
- `Frete` (Number): Valor do frete
- `Frete grátis` (Checkbox): Se o frete é grátis

**Status:** ✅ COMPLETA

**O que foi feito:**
- Adicionado `NOTION_DB_PLANOS` ao objeto DB
- `listarPlanos()` agora consulta o Notion e mapeia as propriedades
- Fallback para planos hardcoded mantido para robustez
- Suporte a variações de nomes (Codigo/Name, Preco/Preço, etc.)
- Removido `PLANOS` de `.env.example` e `README.md`
- Adicionado `NOTION_DB_PLANOS` a `.env.example` e `README.md`
- Documentada estrutura da database de planos no README

**Próximos passos:**
- Compartilhar a database "Planos" (ID: `35cf9483-ef54-8093-a908-f9cd01d2034b`) com a integração "Sistema Faz&Conta" no Notion
- Configurar `NOTION_DB_PLANOS` no ambiente de produção com o ID correto
- Criar as propriedades necessárias na database de planos se não existirem
