# Faz&Conta — Backend

Backend Node.js/Express para o clube de assinatura de caixas infantis Faz&Conta.
Conecta o carrinho de compras ao **Mercado Pago** (pagamentos) e ao **Notion** (banco de dados).
Stateless: nenhum dado é salvo localmente — tudo vai para o Notion.

## Stack

| Camada       | Tecnologia                        |
|--------------|-----------------------------------|
| Runtime      | Node.js >= 18.0.0                 |
| Framework    | Express 4.x                       |
| Pagamentos   | Mercado Pago SDK v3.0.0 (oficial) |
| Banco de dados | Notion API (@notionhq/client)   |
| Segurança    | Helmet, CORS whitelist, rate-limit, HMAC-SHA256 |
| Validação    | express-validator                 |
| Deploy       | Railway (auto-deploy da `main`)   |
| Lint/Format  | ESLint 10 + Prettier              |

## Estrutura

```
src/
  index.js              → servidor Express, middleware e rotas
  mp.js                 → wrapper do Mercado Pago SDK v3.0.0
  notion.js             → operações com a API do Notion
  routes/
    config.js           → GET /api/config
    planos.js           → GET /api/planos
    assinantes.js       → POST /api/assinantes
    checkout.js         → POST /api/mp/checkout
    webhook.js          → POST /api/mp/webhook
    cupons.js           → POST /api/cupons/validar, /api/cupons/usar
  services/
    webhook-processor.js → processadores de eventos do webhook MP
  utils/
    sanitize.js         → funções de sanitização de dados
    validate.js         → middleware de verificação de validação
public/
  index.html            → landing page
  carrinho.html         → carrinho + checkout
```

## Rotas

| Método | Rota                | Auth              | Rate Limit | Descrição                              |
|--------|---------------------|-------------------|------------|----------------------------------------|
| GET    | `/api/config`       | —                 | 100/min    | Retorna MP public key + cupom token    |
| GET    | `/api/planos`       | —                 | 100/min    | Lista planos disponíveis (Notion)      |
| POST   | `/api/assinantes`   | —                 | 100/min    | Cria ou atualiza lead/cliente          |
| POST   | `/api/mp/checkout`  | —                 | 20/min     | Cria preferência ou assinatura no MP   |
| POST   | `/api/mp/webhook`   | HMAC-SHA256       | 100/min    | Recebe notificações do Mercado Pago    |
| POST   | `/api/cupons/validar` | —               | 20/min     | Valida um cupom de desconto            |
| POST   | `/api/cupons/usar`  | X-Internal-Token  | 100/min    | Decrementa uso de cupom (100% desc.)   |
| GET    | `/health`           | —                 | 100/min    | Health check + verificação Notion      |

## Segurança

- **Validação de webhook:** HMAC-SHA256 com `crypto.timingSafeEqual()` contra timing attacks
- **Recálculo de preço:** Total é recalculado no backend, nunca confia no frontend
- **CORS restritivo:** Whitelist via `ALLOWED_ORIGINS` (não usa `origin: '*'`)
- **Rate limiting:** Global 100 req/min + 20 req/min em rotas sensíveis
- **Validação de input:** Todos os endpoints POST usam `express-validator`
- **Helmet:** Headers HTTP de segurança (X-Frame-Options, X-Content-Type-Options, HSTS, etc.)
- **Chaves dinâmicas:** MP public key carregada via `/api/config`, não hardcoded
- **Proteção de cupons:** `/api/cupons/usar` exige token derivado do `WEBHOOK_SECRET`
- **Payload limit:** Body JSON limitado a 50KB
- **Graceful shutdown:** Handlers para SIGTERM e SIGINT

## Variáveis de Ambiente

### Obrigatórias

```
NOTION_TOKEN=secret_...
NOTION_DB_ASSINANTES=<id-do-database>
NOTION_DB_PAGAMENTOS=<id-do-database>
NOTION_DB_CUPONS=<id-do-database>
MP_ACCESS_TOKEN=APP_USR-...          # Privado — apenas backend
MP_PUBLIC_KEY=APP_USR-...            # Público — retornado ao frontend
WEBHOOK_SECRET=<string-aleatoria>
ALLOWED_ORIGINS=https://seudominio.com.br
```

### Opcionais

```
NOTION_DB_PLANOS=<id-do-database>    # Se ausente, usa planos padrão
PORT=3000                            # Default: 3000
RAILWAY_PUBLIC_DOMAIN=...            # Auto-detectado pelo Railway
```

## Databases do Notion

### Planos

| Propriedade       | Tipo     | Descrição                   |
|-------------------|----------|-----------------------------|
| Codigo            | Title    | Código (exp, men, anu)      |
| Nome              | Text     | Nome do plano               |
| Preco             | Number   | Preço                       |
| Preço promocional | Number   | Preço promo (opcional)      |
| Frete             | Number   | Valor do frete              |
| Frete grátis      | Checkbox | Se frete é grátis           |

### Cupons

| Propriedade      | Tipo     | Descrição                                  |
|------------------|----------|--------------------------------------------|
| Código           | Title    | Código do cupom                            |
| Ativo            | Checkbox | Se está ativo                              |
| Desconto %       | Number   | Percentual (10 = 10%, auto-normaliza 0.10) |
| Usos disponíveis | Number   | Limite de usos (opcional)                  |
| Descrição        | Text     | Descrição (opcional)                       |

### Assinantes

| Propriedade       | Tipo   | Descrição                |
|-------------------|--------|--------------------------|
| Nome              | Title  | Nome do assinante        |
| Email             | Email  | E-mail                   |
| WhatsApp          | Phone  | Telefone                 |
| CPF               | Text   | CPF                      |
| Plano             | Select | Experiência/Mensal/Anual |
| Status            | Status | Lead → Ativo → Cancelado |
| Meses pagos       | Number | Contador de meses        |
| ID Assinatura MP  | Text   | ID da assinatura no MP   |
| Data de início    | Date   | Data de início           |

### Pagamentos

| Propriedade | Tipo   | Descrição               |
|-------------|--------|-------------------------|
| ID MP       | Title  | ID do pagamento no MP   |
| E-mail      | Email  | Email do cliente        |
| Valor       | Number | Valor pago              |
| Status      | Status | Pendente/Aprovado/etc.  |
| Plano       | Select | Plano do pagamento      |
| Cupom       | Text   | Cupom usado             |
| Data        | Date   | Data do pagamento       |

## Deploy no Railway

1. Crie um novo projeto → GitHub Repository → selecione este repo
2. Vá em **Variables** e adicione todas as variáveis obrigatórias
3. Railway detecta o `package.json` e faz deploy automaticamente
4. Anote a URL gerada (ex: `fazeconta-backend-production.up.railway.app`)

## Configurar Webhook no Mercado Pago

1. Acesse: https://www.mercadopago.com.br/developers/panel/app
2. Selecione sua aplicação → Webhooks
3. URL: `https://SEU-DOMINIO/api/mp/webhook`
4. Eventos: marque **Pagamentos**
5. Salve

## Desenvolvimento Local

```bash
cp .env.example .env       # Copie e preencha com chaves reais
npm install                 # Instale dependências
npm run dev                 # Servidor com hot-reload (nodemon)
```

### Scripts

```bash
npm run dev          # Desenvolvimento com nodemon
npm run lint         # Verificação ESLint
npm run lint:fix     # Auto-correção ESLint
npm run format       # Formatação Prettier
npm start            # Produção
```

### Verificação

```bash
curl http://localhost:3000/health
curl http://localhost:3000/api/config
curl http://localhost:3000/api/planos
```

## Histórico de Melhorias

### Plano de Ação 3 (2026-05-22)
- Migrado de fetch nativo para SDK oficial do Mercado Pago v3.0.0
- Timeout configurado via SDK (15s) com retries automáticos
- Idempotency key gerada automaticamente pelo SDK
- `fetch-with-timeout.js` removido (SDK gerencia timeouts)
- Correção do validator `.in()` → função condicional no checkout

### Plano de Ação 2 (2025-05-21)
- 17 correções de segurança e qualidade (documentadas em `PLANO_DE_ACAO_2.md`)
- Helmet, CORS ajustado, validação de input, proteção de cupons
- Webhook body parseado uma vez, timeouts, idempotency, auditoria de total
- Sanitização XSS, normalização de desconto, SIGINT handler

### Plano de Ação 1
- 16 tarefas de segurança e qualidade (documentadas em `PLANO_DE_ACAO.md`)
- Modularização em routes/, services/, utils/
- Linting e formatting, planos no Notion, verificação de webhook

## Pendentes (Backlog)

- **Testes automatizados:** Implementar suite de testes (Jest/Vitest)
- **Logging estruturado:** Migrar para Pino com request IDs
- **CSP:** Habilitar Content Security Policy no Helmet
- **Imagens base64:** Extrair para arquivos `.png/.webp` (tarefa manual)
- **Validação de timestamp do webhook:** Rejeitar webhooks antigos (> 5min)
