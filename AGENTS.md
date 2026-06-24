# Instruções para Agentes de IA — Faz&Conta Backend

> Leia este arquivo **inteiro** antes de modificar qualquer código neste projeto.

----

## 1. Visão Geral do Projeto

**Faz&Conta** é um clube de assinatura de caixas infantis (box).
O backend é uma API Node.js/Express que:

- Conecta o carrinho de compras ao **Mercado Pago** (pagamentos) e ao **Notion** (banco de dados)
- Serve arquivos estáticos do frontend (`public/`)
- É **stateless** — nenhum dado persiste localmente, tudo vai para o Notion
- Roda em produção no **Railway** com deploy automático via GitHub (branch `main`)

### Stack Técnica

| Camada       | Tecnologia                          |
|--------------|-------------------------------------|
| Runtime      | Node.js >= 18.0.0                   |
| Framework    | Express 4.x                         |
| Pagamentos   | Mercado Pago SDK v3.0.0 (oficial)   |
| Banco de dados | Notion API (@notionhq/client)     |
| Segurança    | Helmet, CORS whitelist, rate-limit  |
| Validação    | express-validator                   |
| Deploy       | Railway (auto-deploy da main)       |
| Lint/Format  | ESLint 10 + Prettier                |

### Estrutura de Diretórios

```
src/
  index.js              → Express server, middleware, rotas
  mp.js                 → Wrapper do SDK Mercado Pago v3.0.0
  notion.js             → Operações com Notion (CRUD databases)
  routes/
    config.js           → GET /api/config
    planos.js           → GET /api/planos
    assinantes.js       → POST /api/assinantes
    checkout.js         → POST /api/mp/checkout
    webhook.js          → POST /api/mp/webhook
    cupons.js           → POST /api/cupons/validar, /api/cupons/usar
  services/
    webhook-processor.js → Processadores de eventos do webhook MP
  utils/
    validate.js         → Middleware handleValidationErrors
    sanitize.js         → Funções de truncamento/sanitização
public/
  index.html            → Landing page
  carrinho.html         → Carrinho de compras + checkout
```

---

## 2. Regras Obrigatórias de Segurança

### 2.1 Segredos e Variáveis de Ambiente

- **NUNCA** hardcode tokens, chaves ou senhas no código
- **NUNCA** logue `MP_ACCESS_TOKEN`, `NOTION_TOKEN` ou `WEBHOOK_SECRET`
- `MP_PUBLIC_KEY` é pública — pode ser retornada ao frontend via `/api/config`
- `MP_ACCESS_TOKEN` é privada — apenas no backend, jamais exposta
- Todas as variáveis obrigatórias estão em `.env.example`
- O servidor **não inicia** se faltar alguma variável obrigatória (ver `REQUIRED_ENV` em `src/index.js`)

### 2.2 Validação de Input

- Todo endpoint POST **deve** usar `express-validator` + `handleValidationErrors`
- O middleware `handleValidationErrors` fica em `src/utils/validate.js`
- Sanitização de dados de assinantes usa `sanitizarAssinante()` de `src/utils/sanitize.js`
- **Nunca** confie em dados vindos do frontend (preço, desconto, total)
- O backend **sempre** recalcula o total via `calcularTotalBackend()` em `checkout.js`

### 2.3 Proteção de Endpoints

- CORS é whitelist-based (não use `origin: '*'`)
- Rate limit global: 100 req/min; rotas sensíveis: 20 req/min
- Webhook do MP aceita qualquer origin (validação é feita por HMAC-SHA256)
- `/api/cupons/usar` é protegido por `X-Internal-Token` derivado do `WEBHOOK_SECRET`
- Helmet está ativo para headers de segurança HTTP

### 2.4 Webhook do Mercado Pago

- A validação usa **HMAC-SHA256** com `crypto.timingSafeEqual()` contra timing attacks
- O body do webhook é parseado como `express.raw()` antes de JSON.parse
- Após validação, os dados do pagamento são **buscados diretamente na API do MP** (nunca confia no body do webhook)
- Operações de webhook são **idempotentes** (verifica se já existe antes de criar)

### 2.5 Notion como Banco de Dados

- Notion não tem transações atômicas — existe risco de race condition
- Upsert de assinantes: busca por email → cria ou atualiza
- Status segue hierarquia: Lead → Follow up Exp → Ativo → Inativo → Cancelado (não regride)
- Cupons: decrementar `Usos disponíveis` tem race condition conhecida (aceitar risco por ora)
- Timeout de 10s para todas as chamadas ao Notion

---

## 3. Convenções de Código

### 3.1 Estilo

- **JavaScript ES2022** (CommonJS — usa `require`/`module.exports`)
- Aspas simples, sem ponto e vírgula implícito (Prettier cuida)
- Máximo 100 caracteres por linha (Prettier)
- Trailing comma em objetos/arrays multi-line
- Prefira funções `async/await` sobre `.then()`

### 3.2 Nomenclatura

- Arquivos: `kebab-case.js` (ex: `webhook-processor.js`)
- Funções: `camelCase` (ex: `criarPreferencia`, `buscarPagamento`)
- Constantes: `UPPER_SNAKE_CASE` (ex: `CACHE_TTL`, `REQUIRED_ENV`)
- Variáveis do Notion: manter nomes em português das propriedades

### 3.3 Regras de Código

- **NÃO** adicione ou remova comentários existentes sem motivo
- **NÃO** adicione emojis no código (exceto logs de startup/shutdown existentes)
- **NÃO** use `console.log` para debug — se precisar logar, use `console.warn` ou `console.error` com contexto
- **NÃO** crie arquivos de documentação novos sem ser solicitado (exceto AGENTS.md)
- Trate erros com try/catch em route handlers, retorne mensagens genéricas ao cliente
- Nunca exponha stack traces ou `err.message` internos ao cliente

### 3.4 Mercado Pago SDK v3.0.0

O projeto usa o **SDK oficial** (não fetch nativo). Padrão de uso:

```javascript
const { MercadoPagoConfig, Preference } = require('mercadopago');

const client = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN,
  options: { timeout: 15000 },
});

const preference = new Preference(client);
const response = await preference.create({ body: { ... } });
```

Classes disponíveis: `Preference`, `Payment`, `Preapproval`, `PreapprovalPlan`, `AuthorizedPayment`

- Timeout: 15s (configurado no client)
- Idempotency key: gerada automaticamente pelo SDK
- Retries: 2 tentativas automáticas com backoff exponencial
- Todas as respostas retornam diretamente o objeto (sem `.body`)

### 3.5 Notion API

```javascript
const { Client } = require('@notionhq/client');
const notion = new Client({ auth: process.env.NOTION_TOKEN, timeoutMs: 10000 });
```

Helpers definidos em `notion.js`: `txt()`, `titulo()`, `num()`, `sel()`, `nstatus()`, `eml()`, `phone()`, `check()`, `date()`

---

## 4. Fluxos de Negócio

### 4.1 Checkout — Box Experiência (pagamento único)

1. Frontend POST `/api/mp/checkout` com `plano: 'exp'`
2. Backend recalcula total com planos do Notion
3. Cria preferência no MP via `mp.criarPreferencia()`
4. Retorna `{ url, id }` → frontend redireciona para `url` (Checkout Pro)
5. MP notifica via webhook → `processarPagamentoUnico()`

### 4.2 Checkout — Box Mensal/Anual (assinatura)

1. Frontend coleta cartão via Checkout Bricks (MP SDK no browser)
2. Frontend POST `/api/mp/checkout` com `plano: 'men'|'anu'` + `cardToken`
3. Backend recalcula total, garante plano MP, cria assinatura
4. Retorna `{ assinatura_id, status, aprovado }`
5. MP notifica cobranças recorrentes via webhook → `processarCobrancaRecorrente()`

### 4.3 Webhook do Mercado Pago

1. MP POST `/api/mp/webhook` com assinatura HMAC
2. Backend valida assinatura → busca dados na API do MP
3. Cria/atualiza pagamento no Notion
4. Atualiza status do assinante no Notion
5. Decrementa uso de cupom se aplicável

### 4.4 Cupom 100% Desconto

1. Frontend valida cupom → POST `/api/cupons/validar`
2. Se desconto = 100%, frontend chama `/api/cupons/usar` com `X-Internal-Token`
3. Backend valida token (derivado de WEBHOOK_SECRET), decrementa usos
4. Não passa pelo MP (pagamento = R$0)

---

## 5. Verificação e Qualidade

### Comandos

```bash
npm run lint          # ESLint — deve passar sem erros
npm run lint:fix      # Auto-fix
npm run format        # Prettier — formata src/ e public/
npm run dev           # Servidor local com nodemon
npm start             # Produção
```

### Antes de Qualquer Commit

1. `npm run lint` — 0 erros, 0 warnings
2. `npm run format` — todos os arquivos formatados
3. Testar localmente: `npm run dev` + `curl http://localhost:3000/health`

### Testes Manuais Essenciais

```bash
curl http://localhost:3000/health
curl http://localhost:3000/api/config
curl http://localhost:3000/api/planos
curl -X POST http://localhost:3000/api/cupons/validar \
  -H "Content-Type: application/json" \
  -d '{"codigo":"TESTE"}'
```

---

## 6. Deploy e Ambiente

### Railway (Produção)

- Branch de deploy: `main`
- Deploy automático ao push
- HTTPS automático via Railway
- `trust proxy: 1` configurado para IP real atrás do proxy
- Variável `RAILWAY_PUBLIC_DOMAIN` é auto-detectada

### Variáveis Obrigatórias

```
NOTION_TOKEN
NOTION_DB_ASSINANTES
NOTION_DB_PAGAMENTOS
NOTION_DB_CUPONS
NOTION_DB_PLANOS        (opcional — fallback para planos padrão)
MP_ACCESS_TOKEN
MP_PUBLIC_KEY
WEBHOOK_SECRET
ALLOWED_ORIGINS
PORT                    (opcional — default 3000)
```

---

## 7. Problemas Conhecidos e Limitações

1. **Race condition em cupons:** Dois requests simultâneos podem usar o mesmo cupom. Notion não suporta transações atômicas. Risco aceito.
2. **Race condition em upsert de assinantes:** Mesmo problema. Mitigado pelo fluxo normal de uso (1 cliente = 1 checkout por vez).
3. **CSP desabilitado:** Helmet está com `contentSecurityPolicy: false` porque o frontend usa inline scripts e recursos externos (Google Fonts, Clarity, MP SDK).
4. **Logging não estruturado:** Usa `console.log/error/warn`. Migração para Pino está no backlog.
5. **Sem testes automatizados:** Não há suite de testes. Prioridade futura.
6. **Cache de planos MP em memória:** TTL de 30min, perdido ao reiniciar. Aceitável para o volume atual.

---

## 8. O Que NÃO Fazer

- **NÃO** remova o Helmet ou o rate-limit
- **NÃO** troque o CORS para `origin: '*'`
- **NÃO** confie no total enviado pelo frontend
- **NÃO** exponha `MP_ACCESS_TOKEN` ou `WEBHOOK_SECRET` em logs ou respostas
- **NÃO** use `innerHTML` para renderizar dados do usuário sem sanitização
- **NÃO** faça push direto na `main` sem testar localmente
- **NÃO** remova a validação de assinatura HMAC do webhook
- **NÃO** remova `handleValidationErrors` dos validators
- **NÃO** execute `pkill`, `rm -rf` ou comandos destrutivos
- **NÃO** faça commit sem aprovação explícita do usuário
