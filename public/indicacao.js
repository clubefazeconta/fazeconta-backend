(() => {
  const parametros = new URLSearchParams(location.search);
  const camposUtm = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'];
  const chaveUtm = 'fazeconta.utm-indicacao';
  const normalizarUtm = (obter) =>
    Object.fromEntries(
      camposUtm.flatMap((campo) => {
        const valor = obter(campo);
        const limpo = typeof valor === 'string' ? valor.trim().slice(0, 200) : '';
        return limpo ? [[campo, limpo]] : [];
      }),
    );
  let utm = normalizarUtm((campo) => parametros.get(campo));
  try {
    const salvo = JSON.parse(sessionStorage.getItem(chaveUtm));
    const primeiro = normalizarUtm((campo) => salvo?.[campo]);
    if (Object.keys(primeiro).length) {
      utm = primeiro;
    } else if (Object.keys(utm).length) {
      sessionStorage.setItem(chaveUtm, JSON.stringify(utm));
    }
  } catch {
    // Os links para o carrinho também levam as UTMs na URL.
  }
  window.utmIndicacao = Object.keys(utm).length ? utm : undefined;

  if (document.currentScript?.hasAttribute('data-utm-only')) return;

  const linksCarrinho = document.querySelectorAll('a[href^="/carrinho"]');
  if (window.utmIndicacao) {
    for (const link of linksCarrinho) {
      const destino = new URL(link.href);
      for (const [campo, valor] of Object.entries(utm)) destino.searchParams.set(campo, valor);
      link.href = destino.href;
    }
  }

  const codigo = parametros.get('cupom')?.trim().toUpperCase();
  const chave = 'fazeconta.cupom-indicacao';

  if (codigo && codigo.length <= 50) {
    try {
      sessionStorage.setItem(chave, codigo);
    } catch {
      // A navegação para o carrinho também leva o código na URL.
    }

    linksCarrinho.forEach((link) => {
      const destino = new URL(link.href);
      destino.searchParams.set('cupom', codigo);
      link.href = destino.href;
    });

    fetch('/api/afiliadas/acessos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ codigo }),
      keepalive: true,
    }).catch(() => {});
  }
})();
