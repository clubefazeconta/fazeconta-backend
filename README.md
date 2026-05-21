# Faz&Conta — Backend

Backend Node.js/Express que conecta o carrinho ao Mercado Pago e ao Notion.
Stateless: nenhum dado é salvo localmente — tudo vai para o Notion.

## Estrutura

```
src/
  index.js              → servidor Express, middleware e import de rotas
  notion.js             → todas as operações com a API do Notion
  mp.js                 → wrapper da API do Mercado Pago
  routes/
    config.js           → GET /api/config
    planos.js           → GET /api/planos
    assinantes.js       → POST /api/assinantes
    checkout.js         → POST /api/mp/checkout
    webhook.js          → POST /api/mp/webhook
    cupons.js           → POST /api/cupons/validar, /api/cupons/usar
  services/
    webhook-processor.js → processadores de webhook do Mercado Pago
  utils/
    sanitize.js          → funções de sanitização de dados
.env.example → variáveis de ambiente necessárias
```

## Rotas

| Método | Rota                   | Descrição                              |
|--------|------------------------|----------------------------------------|
| GET    | /api/config            | Retorna configurações (MP public key)  |
| GET    | /api/planos            | Lista os planos disponíveis            |
| POST   | /api/assinantes        | Cria ou atualiza lead/cliente          |
| POST   | /api/mp/checkout       | Cria preferência no Mercado Pago       |
| POST   | /api/mp/webhook        | Recebe notificações do Mercado Pago    |
| POST   | /api/cupons/validar    | Valida um cupom de desconto            |
| POST   | /api/cupons/usar       | Decrementa uso de cupom (100% desconto)|
| GET    | /health                | Health check com verificação do Notion  |

## Deploy no Railway

1. Crie um novo projeto → GitHub Repository → selecione este repo
2. Vá em **Variables** e adicione:

```
NOTION_TOKEN=secret_...
NOTION_DB_ASSINANTES=<id-do-database>
NOTION_DB_PAGAMENTOS=<id-do-database>
NOTION_DB_CUPONS=<id-do-database>
NOTION_DB_PLANOS=<id-do-database>
MP_ACCESS_TOKEN=APP_USR-...
MP_PUBLIC_KEY=APP_USR-...
ALLOWED_ORIGINS=https://SEU-PROJETO.up.railway.app
WEBHOOK_SECRET=<string-aleatoria-longa>
```

3. Railway detecta o `package.json` e faz o deploy automaticamente.
4. Anote a URL gerada (ex: `fazeconta-backend.up.railway.app`).

## Segurança

- **Validação de webhook:** O webhook do Mercado Pago valida assinatura HMAC-SHA256 para evitar pagamentos forjados
- **Recálculo de preço:** O valor total é recalculado no backend, não confia no frontend
- **CORS restritivo:** Apenas origens configuradas em `ALLOWED_ORIGINS` podem acessar a API
- **Validação de input:** Todos os endpoints validam os dados recebidos com `express-validator`
- **Chaves dinâmicas:** A chave pública do MP é carregada via `/api/config`, não hardcoded

### Database de Planos

A database de planos deve ter a seguinte estrutura (compartilhe com a integração "Sistema Faz&Conta"):

| Propriedade | Tipo | Descrição |
|-------------|------|-----------|
| Codigo | Title | Código do plano (ex: exp, men, anu) |
| Nome | Text | Nome do plano (ex: Box Experiência) |
| Preco | Number | Preço do plano |
| Preço promocional | Number (opcional) | Preço promocional |
| Frete | Number | Valor do frete |
| Frete grátis | Checkbox | Se o frete é grátis |

## Configurar Webhook no Mercado Pago

1. Acesse: https://www.mercadopago.com.br/developers/panel/app
2. Selecione sua aplicação → Webhooks
3. URL: `https://SEU-PROJETO.up.railway.app/api/mp/webhook`
4. Eventos: marque **Pagamentos**
5. Salve

## Desenvolvimento local

```bash
cp .env.example .env
# Preencha o .env com suas chaves reais
npm install
npm run dev
```

## Scripts disponíveis

```bash
npm run dev          # Inicia o servidor em modo desenvolvimento
npm run lint         # Verifica problemas de código com ESLint
npm run lint:fix     # Corrige problemas de código automaticamente
npm run format       # Formata o código com Prettier
npm start            # Inicia o servidor em modo produção
```
