const mp = require('../mp');
const notion = require('../notion');

async function processarPagamentoUnico(paymentId) {
  const dados = await mp.buscarPagamento(paymentId);
  const { status, payer, transaction_amount, metadata } = dados;

  // Prioriza email do metadata (mais confiável que payer.email em Pix)
  const emailCliente = metadata?.email_cliente || payer?.email || '';
  const valor = transaction_amount || 0;
  const plano = metadata?.plano || 'exp';
  const cupomUsado = metadata?.cupom || null;

  console.log(`Pagamento único #${paymentId}: ${status} | ${emailCliente} | R$${valor}`);

  // Só processa se tiver email válido
  if (!emailCliente) {
    console.warn(`Pagamento #${paymentId} sem email — ignorado`);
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
  const emailCliente = assinatura.payer_email || '';
  const plano = assinatura.metadata?.plano || 'men';
  const cupomUsado = assinatura.metadata?.cupom || null;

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
  const emailCliente = assinatura.payer_email || '';

  console.log(`Status assinatura ${assinaturaId}: ${status} | ${emailCliente}`);

  if (status === 'cancelled' && emailCliente) {
    await notion.upsertAssinante({ email: emailCliente, status: 'cancelado' });
  } else if (status === 'paused' && emailCliente) {
    await notion.upsertAssinante({ email: emailCliente, status: 'inativo' });
  } else if (status === 'authorized' && emailCliente) {
    await notion.upsertAssinante({ email: emailCliente, status: 'ativo' });
  } else if (status === 'pending' && emailCliente) {
    await notion.upsertAssinante({ email: emailCliente, status: 'aguardando_pagamento' });
  } else {
    console.warn(
      `Status de assinatura não tratado: ${status} para ${emailCliente || assinaturaId}`,
    );
  }
}

module.exports = {
  processarPagamentoUnico,
  processarCobrancaRecorrente,
  processarStatusAssinatura,
};
