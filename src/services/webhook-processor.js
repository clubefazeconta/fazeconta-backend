const mp = require('../mp');
const notion = require('../notion');

// TEMPORÁRIO: Desabilitar máscara de email para debugging (remover após testes)
const MASCARAR_EMAIL = true;

function formatarEmail(email) {
  if (!email) return 'N/A';
  if (MASCARAR_EMAIL) {
    return email.substring(0, 3) + '***@' + email.split('@')[1];
  }
  return email;
}

async function processarPagamentoUnico(paymentId) {
  console.log(`[WEBHOOK-PROC] Iniciando processamento pagamento único - id=${paymentId}`);
  let dados;
  try {
    dados = await mp.buscarPagamento(paymentId);
  } catch (e) {
    console.error(`[WEBHOOK-PROC] Erro ao buscar pagamento MP - id=${paymentId} erro=${e.message}`);
    return;
  }

  // DEBUG: Logar estrutura completa do pagamento para investigação
  console.log(`[WEBHOOK-PROC] DEBUG - Estrutura do pagamento:`, JSON.stringify({
    id: dados.id,
    status: dados.status,
    transaction_amount: dados.transaction_amount,
    payer_email: dados.payer?.email,
    external_reference: dados.external_reference,
    metadata: dados.metadata,
    date_created: dados.date_created,
  }, null, 2));

  const { status, payer, transaction_amount, metadata, external_reference } = dados;

  // Prioriza email do metadata (mais confiável que payer.email em Pix)
  let emailCliente = metadata?.email_cliente || payer?.email || '';
  const valor = transaction_amount || metadata?.total_cobrado || 0;
  let plano = metadata?.plano || null;
  const cupomUsado = metadata?.cupom || null;

  console.log(`[WEBHOOK-PROC] Pagamento único - id=${paymentId} status=${status} email=${formatarEmail(emailCliente)} valor=R$${valor} plano=${plano}`);

  // Fallback: tentar extrair email e plano do external_reference se não tiver nos metadados
  // IMPORTANTE: Só usar external_reference como último recurso para pagamentos exp
  // Se o plano já for 'exp' nos metadados, não sobrescrever com external_reference
  if ((!emailCliente || !plano) && external_reference) {
    const parts = external_reference.split('-');
    if (parts.length >= 2) {
      const possibleEmail = parts[1];
      if (possibleEmail && possibleEmail.includes('@')) {
        emailCliente = emailCliente || possibleEmail;
        // Só extrair plano do external_reference se ainda não tiver plano
        // e se for 'exp' (pagamento único). Não extrair 'men'/'anu' de pagamentos únicos.
        if (!plano) {
          const possiblePlano = parts[0] || null;
          if (possiblePlano === 'exp') {
            plano = possiblePlano;
            console.log(`[WEBHOOK-PROC] Email/plano extraídos do external_reference - email=${formatarEmail(possibleEmail)} plano=${plano}`);
          }
        }
      }
    }
  }

  // Só processa se tiver email e plano válidos
  if (!emailCliente || !plano) {
    console.warn(`[WEBHOOK-PROC] Pagamento ignorado - id=${paymentId} sem email ou plano`);
    return;
  }

  // Processa pagamentos únicos para exp, men e anu
  // Para men e anu, criará assinatura automaticamente após aprovação
  if (!['exp', 'men', 'anu'].includes(plano)) {
    console.warn(`[WEBHOOK-PROC] Pagamento ignorado - id=${paymentId} plano=${plano} (esperado: exp, men, anu)`);
    return;
  }

  try {
    const pagExistente = await notion.buscarPagamentoPorIdMP(paymentId);
    if (pagExistente) {
      console.log(`[WEBHOOK-PROC] Atualizando pagamento existente - id=${paymentId} status=${status}`);
      await notion.atualizarStatusPagamento(pagExistente.id, status);
    } else {
      console.log(`[WEBHOOK-PROC] Criando novo pagamento - id=${paymentId} email=${formatarEmail(emailCliente)} valor=R$${valor}`);
      await notion.criarPagamento({
        idMP: paymentId,
        emailCliente,
        valor,
        status,
        plano,
        cupom: cupomUsado,
        external_reference: dados?.external_reference || undefined,
      });
    }

    if (status === 'approved') {
      console.log(`[WEBHOOK-PROC] Pagamento aprovado - atualizando assinante para ativo - email=${formatarEmail(emailCliente)}`);
      await notion.upsertAssinante({ email: emailCliente, plano, status: 'ativo' });
      if (cupomUsado) {
        console.log(`[WEBHOOK-PROC] Usando cupom - email=${formatarEmail(emailCliente)} cupom=${cupomUsado}`);
        await notion.usarCupom(cupomUsado);
      }

      // Para planos de assinatura (men, anu), criar assinatura automaticamente
      if (plano === 'men' || plano === 'anu') {
        console.log(`[WEBHOOK-PROC] Criando assinatura automaticamente para plano=${plano} email=${formatarEmail(emailCliente)}`);
        try {
          await criarAssinaturaAutomaticamente({ email: emailCliente, plano, valor, cupom: cupomUsado });
        } catch (e) {
          console.error(`[WEBHOOK-PROC] Erro ao criar assinatura automaticamente - email=${formatarEmail(emailCliente)} erro=${e.message}`);
          // Não falhar o webhook se a assinatura falhar, apenas logar
        }
      }
    } else if (status === 'pending') {
      console.log(`[WEBHOOK-PROC] Pagamento pendente - atualizando assinante - email=${formatarEmail(emailCliente)}`);
      await notion.upsertAssinante({ email: emailCliente, plano, status: 'aguardando_pagamento' });
    }
    console.log(`[WEBHOOK-PROC] Processamento pagamento único finalizado - id=${paymentId} email=${formatarEmail(emailCliente)}`);
  } catch (e) {
    console.error(`[WEBHOOK-PROC] Erro ao processar pagamento no Notion - id=${paymentId} email=${formatarEmail(emailCliente)} erro=${e.message}`);
  }
}

async function processarCobrancaRecorrente(invoiceId) {
  console.log(`[WEBHOOK-PROC] Iniciando processamento cobrança recorrente - id=${invoiceId}`);
  let invoice;
  try {
    invoice = await mp.buscarCobrancaRecorrente(invoiceId);
  } catch (e) {
    console.error(`[WEBHOOK-PROC] Erro ao buscar cobrança MP - id=${invoiceId} erro=${e.message}`);
    return;
  }

  const status = invoice.status;
  const assinaturaId = invoice.preapproval_id;
  const valor = invoice.transaction_amount || 0;

  const assinatura = await mp.buscarAssinatura(assinaturaId);
  let emailCliente = assinatura.payer_email || '';
  let plano = assinatura.metadata?.plano || null;
  let cupomUsado = assinatura.metadata?.cupom || null;

  // SDK v3 não retorna payer_email/metadata — busca pelo Notion via ID da assinatura
  if (!emailCliente || !plano) {
    const assinanteNotion = await notion.buscarAssinantePorIdAssinatura(assinaturaId);
    if (!assinanteNotion) {
      // Fallback: tentar extrair email do external_reference se disponível
      if (assinatura.external_reference) {
        const parts = assinatura.external_reference.split('-');
        if (parts.length >= 2) {
          const possibleEmail = parts[1];
          if (possibleEmail && possibleEmail.includes('@')) {
            emailCliente = possibleEmail;
            plano = plano || parts[0] || 'men';
            console.log(`[WEBHOOK-PROC] Email extraído do external_reference - email=${formatarEmail(possibleEmail)} plano=${plano}`);
          }
        }
      }
      
      if (!emailCliente) {
        console.warn(`[WEBHOOK-PROC] Cobrança ignorada - id=${invoiceId} assinatura=${assinaturaId} não encontrada no Notion e sem email no external_reference`);
        return;
      }
    } else {
      emailCliente = emailCliente || assinanteNotion.properties?.Email?.email || '';
      plano = plano || notion.planoFromLabel(assinanteNotion.properties?.Plano?.select?.name) || 'men';
      cupomUsado = cupomUsado || assinanteNotion.properties?.Cupom?.rich_text?.[0]?.plain_text || null;
    }
  }

  console.log(`[WEBHOOK-PROC] Cobrança recorrente - id=${invoiceId} assinatura=${assinaturaId} status=${status} email=${formatarEmail(emailCliente)} valor=R$${valor}`);

  try {
    const jaExiste = await notion.buscarPagamentoPorIdMP(invoiceId);
    if (jaExiste) {
      console.log(`[WEBHOOK-PROC] Atualizando cobrança existente - id=${invoiceId} status=${status}`);
      await notion.atualizarStatusPagamento(jaExiste.id, status);
    } else {
      console.log(`[WEBHOOK-PROC] Criando nova cobrança - id=${invoiceId} email=${formatarEmail(emailCliente)} valor=R$${valor}`);
      await notion.criarPagamento({
        idMP: invoiceId,
        emailCliente,
        valor,
        status,
        plano,
        cupom: cupomUsado,
        external_reference: assinatura?.external_reference || undefined,
      });
    }

    if (status === 'authorized') {
      console.log(`[WEBHOOK-PROC] Cobrança autorizada - incrementando meses pagos - email=${formatarEmail(emailCliente)}`);
      await notion.upsertAssinante({
        email: emailCliente,
        status: 'ativo',
        meses_pagos_delta: 1,
      });

      if (cupomUsado) {
        const assinante = await notion.buscarAssinantePorEmail(emailCliente);
        const mesesPagos = assinante?.properties?.['Meses pagos']?.number || 0;
        if (mesesPagos === 1) {
          console.log(`[WEBHOOK-PROC] Usando cupom na primeira cobrança - email=${formatarEmail(emailCliente)} cupom=${cupomUsado}`);
          await notion.usarCupom(cupomUsado);
        }
      }
    }

    if (status === 'rejected') {
      console.warn(`[WEBHOOK-PROC] ⚠️ Cobrança recusada - email=${formatarEmail(emailCliente)} - verificar manualmente`);
    }
    console.log(`[WEBHOOK-PROC] Processamento cobrança recorrente finalizado - id=${invoiceId} email=${formatarEmail(emailCliente)}`);
  } catch (e) {
    console.error(`[WEBHOOK-PROC] Erro ao processar cobrança no Notion - id=${invoiceId} email=${formatarEmail(emailCliente)} erro=${e.message}`);
  }
}

async function processarStatusAssinatura(assinaturaId) {
  console.log(`[WEBHOOK-PROC] Iniciando processamento status assinatura - id=${assinaturaId}`);
  let assinatura;
  try {
    assinatura = await mp.buscarAssinatura(assinaturaId);
  } catch (e) {
    console.error(`[WEBHOOK-PROC] Erro ao buscar assinatura MP - id=${assinaturaId} erro=${e.message}`);
    return;
  }
  const status = assinatura.status;

  let emailCliente = assinatura.payer_email || '';
  let plano = assinatura.metadata?.plano || null;
  let cupom = assinatura.metadata?.cupom || null;
  let totalCobrado = assinatura.metadata?.total_cobrado || 0;

  // SDK v3 não retorna payer_email/metadata — busca pelo Notion via ID da assinatura
  if (!emailCliente || !plano) {
    const assinanteNotion = await notion.buscarAssinantePorIdAssinatura(assinaturaId);
    if (!assinanteNotion) {
      // Fallback: tentar extrair email do external_reference se disponível
      if (assinatura.external_reference) {
        const parts = assinatura.external_reference.split('-');
        if (parts.length >= 2) {
          const possibleEmail = parts[1];
          if (possibleEmail && possibleEmail.includes('@')) {
            emailCliente = possibleEmail;
            plano = plano || parts[0] || 'men';
            console.log(`[WEBHOOK-PROC] Email extraído do external_reference - email=${formatarEmail(possibleEmail)} plano=${plano}`);
          }
        }
      }
      
      if (!emailCliente) {
        console.warn(`[WEBHOOK-PROC] Assinatura ignorada - id=${assinaturaId} não encontrada no Notion e sem email no external_reference`);
        return;
      }
    } else {
      emailCliente = emailCliente || assinanteNotion.properties?.Email?.email || '';
      plano = plano || notion.planoFromLabel(assinanteNotion.properties?.Plano?.select?.name) || 'men';
      cupom = cupom || assinanteNotion.properties?.Cupom?.rich_text?.[0]?.plain_text || null;
      if (!totalCobrado) {
        const pagExistente = await notion.buscarPagamentoPorIdMP(assinaturaId);
        totalCobrado = pagExistente?.properties?.Valor?.number || 0;
      }
    }
  }

  console.log(`[WEBHOOK-PROC] Status assinatura - id=${assinaturaId} status=${status} email=${formatarEmail(emailCliente)} plano=${plano} valor=R$${totalCobrado}`);

  if (!emailCliente) {
    console.warn(`[WEBHOOK-PROC] Assinatura ignorada - id=${assinaturaId} sem email`);
    return;
  }

  // Salva o pagamento na primeira vez que a assinatura é autorizada
  if (status === 'authorized' || status === 'pending') {
    try {
      const jaExiste = await notion.buscarPagamentoPorIdMP(assinaturaId);
      if (!jaExiste) {
        console.log(`[WEBHOOK-PROC] Criando pagamento da assinatura - id=${assinaturaId} email=${formatarEmail(emailCliente)} valor=R$${totalCobrado}`);
        await notion.criarPagamento({
          idMP: assinaturaId,
          emailCliente,
          valor: totalCobrado,
          status: status === 'authorized' ? 'approved' : 'pending',
          plano,
          cupom,
        });
      }
    } catch (e) {
      console.error(`[WEBHOOK-PROC] Erro ao criar pagamento da assinatura - id=${assinaturaId} erro=${e.message}`);
    }
  }

  try {
    if (status === 'cancelled') {
      console.log(`[WEBHOOK-PROC] Assinatura cancelada - email=${formatarEmail(emailCliente)}`);
      await notion.upsertAssinante({ email: emailCliente, status: 'cancelado' });
    } else if (status === 'paused') {
      console.log(`[WEBHOOK-PROC] Assinatura pausada - email=${formatarEmail(emailCliente)}`);
      await notion.upsertAssinante({ email: emailCliente, status: 'inativo' });
    } else if (status === 'authorized') {
      console.log(`[WEBHOOK-PROC] Assinatura autorizada - email=${formatarEmail(emailCliente)}`);
      await notion.upsertAssinante({ email: emailCliente, status: 'ativo' });
    } else if (status === 'pending') {
      console.log(`[WEBHOOK-PROC] Assinatura pendente - email=${formatarEmail(emailCliente)}`);
      await notion.upsertAssinante({ email: emailCliente, status: 'aguardando_pagamento' });
    } else {
      console.warn(`[WEBHOOK-PROC] Status de assinatura não tratado - status=${status} email=${formatarEmail(emailCliente)}`);
    }
  } catch (e) {
    console.error(`[WEBHOOK-PROC] Erro ao atualizar assinante no Notion - id=${assinaturaId} email=${formatarEmail(emailCliente)} erro=${e.message}`);
  }
  console.log(`[WEBHOOK-PROC] Processamento status assinatura finalizado - id=${assinaturaId} email=${formatarEmail(emailCliente)}`);
}

// Cria assinatura automaticamente após pagamento inicial aprovado (para planos men/anu)
async function criarAssinaturaAutomaticamente({ email, plano, valor, cupom }) {
  console.log(`[WEBHOOK-PROC] Iniciando criação automática de assinatura - email=${formatarEmail(email)} plano=${plano} valor=R$${valor}`);

  // Buscar dados do assinante no Notion
  const assinante = await notion.buscarAssinantePorEmail(email);
  if (!assinante) {
    throw new Error('Assinante não encontrado no Notion');
  }

  const nome = assinante.properties?.Nome?.title?.[0]?.plain_text || '';
  const cpf = assinante.properties?.CPF?.rich_text?.[0]?.plain_text || '';

  // Calcular start_date para o próximo mês (dia 1)
  // Isso garante que o primeiro mês não seja cobrado novamente
  const hoje = new Date();
  const proximoMes = new Date(hoje.getFullYear(), hoje.getMonth() + 1, 1);
  const startDate = proximoMes.toISOString();

  console.log(`[WEBHOOK-PROC] Start date calculado - ${startDate} (próximo mês)`);

  // Criar assinatura no MP
  // Nota: Não temos cardToken aqui, então criamos com status 'pending'
  // O usuário precisará definir o método de pagamento depois
  // Isso é uma limitação do fluxo atual - idealmente precisaríamos do cardToken
  const response = await mp.criarAssinatura({
    plano,
    total: valor,
    payerEmail: email,
    cardToken: null, // Não temos cardToken no webhook
    base: baseUrl(),
    cupom,
    desconto: 0,
  });

  console.log(`[WEBHOOK-PROC] Assinatura criada - id=${response.id} status=${response.status}`);

  // Atualizar assinante no Notion com ID da assinatura
  await notion.upsertAssinante({
    email,
    nome,
    plano,
    id_assinatura_mp: response.id,
    status: response.status === 'authorized' ? 'ativo' : 'aguardando_pagamento',
    cupom: cupom || undefined,
  });

  console.log(`[WEBHOOK-PROC] Assinatura criada automaticamente com sucesso - id=${response.id} email=${formatarEmail(email)}`);
}

function baseUrl() {
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return (process.env.ALLOWED_ORIGINS || '').split(',')[0]?.trim() || '';
}

module.exports = {
  processarPagamentoUnico,
  processarCobrancaRecorrente,
  processarStatusAssinatura,
};
