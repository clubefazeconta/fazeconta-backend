const mp = require('../mp');
const notion = require('../notion');

async function processarPagamentoUnico(paymentId) {
  const dados = await mp.buscarPagamento(paymentId);
  const { status, payer, transaction_amount, metadata, external_reference } = dados;

  // Prioriza email do metadata (mais confiável que payer.email em Pix)
  let emailCliente = metadata?.email_cliente || payer?.email || '';
  const valor = transaction_amount || metadata?.total_cobrado || 0;
  let plano = metadata?.plano || null;
  const cupomUsado = metadata?.cupom || null;

  console.log(`Pagamento único #${paymentId}: ${status} | ${emailCliente} | R$${valor} | plano=${plano}`);

  // Fallback: tentar extrair email e plano do external_reference se não tiver nos metadados
  if ((!emailCliente || !plano) && external_reference) {
    const parts = external_reference.split('-');
    if (parts.length >= 2) {
      const possibleEmail = parts[1];
      if (possibleEmail && possibleEmail.includes('@')) {
        emailCliente = emailCliente || possibleEmail;
        plano = plano || parts[0] || null;
        console.log(`Pagamento #${paymentId}: email/plano extraídos do external_reference=${emailCliente} plano=${plano}`);
      }
    }
  }

  // Só processa se tiver email e plano válidos
  if (!emailCliente || !plano) {
    console.warn(`Pagamento #${paymentId} sem email ou plano nos metadados/external_reference — ignorado`);
    return;
  }

  // Só processa pagamentos únicos (exp), não assinaturas
  if (plano !== 'exp') {
    console.log(`Pagamento #${paymentId} é assinatura (${plano}) — tratado pelo webhook de preapproval`);
    return;
  }

  const pagExistente = await notion.buscarPagamentoPorIdMP(paymentId);
  if (pagExistente) {
    await notion.atualizarStatusPagamento(pagExistente.id, status);
  } else {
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
    await notion.upsertAssinante({ email: emailCliente, plano, status: 'ativo' });
    if (cupomUsado) await notion.usarCupom(cupomUsado);
  } else if (status === 'pending') {
    await notion.upsertAssinante({ email: emailCliente, plano, status: 'aguardando_pagamento' });
  }
}

async function processarCobrancaRecorrente(invoiceId) {
  const invoice = await mp.buscarCobrancaRecorrente(invoiceId);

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
            console.log(`Cobrança #${invoiceId}: email extraído do external_reference=${emailCliente} plano=${plano}`);
          }
        }
      }
      
      if (!emailCliente) {
        console.warn(`Cobrança #${invoiceId}: assinatura ${assinaturaId} não encontrada no Notion e sem email no external_reference — ignorado`);
        return;
      }
    } else {
      emailCliente = emailCliente || assinanteNotion.properties?.Email?.email || '';
      plano = plano || notion.planoFromLabel(assinanteNotion.properties?.Plano?.select?.name) || 'men';
      cupomUsado = cupomUsado || assinanteNotion.properties?.Cupom?.rich_text?.[0]?.plain_text || null;
    }
  }

  console.log(
    `Cobrança recorrente #${invoiceId} (assinatura ${assinaturaId}): ${status} | ${emailCliente}`,
  );

  const jaExiste = await notion.buscarPagamentoPorIdMP(invoiceId);
  if (jaExiste) {
    await notion.atualizarStatusPagamento(jaExiste.id, status);
  } else {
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
    await notion.upsertAssinante({
      email: emailCliente,
      status: 'ativo',
      meses_pagos_delta: 1,
    });

    if (cupomUsado) {
      const assinante = await notion.buscarAssinantePorEmail(emailCliente);
      const mesesPagos = assinante?.properties?.['Meses pagos']?.number || 0;
      if (mesesPagos === 1) await notion.usarCupom(cupomUsado);
    }
  }

  if (status === 'rejected') {
    console.warn(`⚠️ Cobrança recusada para ${emailCliente} — verificar manualmente.`);
  }
}

async function processarStatusAssinatura(assinaturaId) {
  const assinatura = await mp.buscarAssinatura(assinaturaId);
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
            console.log(`Status assinatura ${assinaturaId}: email extraído do external_reference=${emailCliente} plano=${plano}`);
          }
        }
      }
      
      if (!emailCliente) {
        console.warn(`Assinatura ${assinaturaId} não encontrada no Notion e sem email no external_reference — ignorado`);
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

  console.log(`Status assinatura ${assinaturaId}: ${status} | ${emailCliente} | plano=${plano} | R$${totalCobrado}`);

  if (!emailCliente) {
    console.warn(`Assinatura ${assinaturaId} sem email — ignorado`);
    return;
  }

  // Salva o pagamento na primeira vez que a assinatura é autorizada
  if (status === 'authorized' || status === 'pending') {
    const jaExiste = await notion.buscarPagamentoPorIdMP(assinaturaId);
    if (!jaExiste) {
      await notion.criarPagamento({
        idMP: assinaturaId,
        emailCliente,
        valor: totalCobrado,
        status: status === 'authorized' ? 'approved' : 'pending',
        plano,
        cupom,
      });
    }
  }

  if (status === 'cancelled') {
    await notion.upsertAssinante({ email: emailCliente, status: 'cancelado' });
  } else if (status === 'paused') {
    await notion.upsertAssinante({ email: emailCliente, status: 'inativo' });
  } else if (status === 'authorized') {
    await notion.upsertAssinante({ email: emailCliente, status: 'ativo' });
  } else if (status === 'pending') {
    await notion.upsertAssinante({ email: emailCliente, status: 'aguardando_pagamento' });
  } else {
    console.warn(`Status de assinatura não tratado: ${status} para ${emailCliente}`);
  }
}

module.exports = {
  processarPagamentoUnico,
  processarCobrancaRecorrente,
  processarStatusAssinatura,
};
