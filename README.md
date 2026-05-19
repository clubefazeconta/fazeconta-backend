# Faz&Conta — Backend

Backend Node.js/Express que conecta o carrinho ao Mercado Pago e ao Notion.
Stateless: nenhum dado é salvo localmente — tudo vai para o Notion.

## Estrutura

```
src/
  index.js   → servidor Express com todas as rotas
  notion.js  → todas as operações com a API do Notion
.env.example → variáveis de ambiente necessárias
```

## Rotas

| Método | Rota                   | Descrição                              |
|--------|------------------------|----------------------------------------|
| GET    | /api/planos            | Lista os planos disponíveis            |
| POST   | /api/assinantes        | Cria ou atualiza lead/cliente          |
| POST   | /api/mp/checkout       | Cria preferência no Mercado Pago       |
| POST   | /api/mp/webhook        | Recebe notificações do Mercado Pago    |
| POST   | /api/cupons/validar    | Valida um cupom de desconto            |
| POST   | /api/cupons/usar       | Decrementa uso de cupom (100% desconto)|
| GET    | /health                | Health check                           |

## Deploy no Railway

1. Crie um novo projeto → GitHub Repository → selecione este repo
2. Vá em **Variables** e adicione:

```
NOTION_TOKEN=secret_...
NOTION_DB_ASSINANTES=35cf9483ef548061ba49e0d316ee9dcc
NOTION_DB_PAGAMENTOS=365f9483ef54809f8155f92e89dd6282
NOTION_DB_CUPONS=365f9483ef54806c914cf74f4e471016
MP_ACCESS_TOKEN=APP_USR-...
ALLOWED_ORIGINS=https://SEU-PROJETO.up.railway.app
```

3. Railway detecta o `package.json` e faz o deploy automaticamente.
4. Anote a URL gerada (ex: `fazeconta-backend.up.railway.app`).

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
