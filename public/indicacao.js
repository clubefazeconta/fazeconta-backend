(() => {
  const codigo = new URLSearchParams(location.search).get('cupom')?.trim().toUpperCase();
  const chave = 'fazeconta.cupom-indicacao';

  if (codigo && codigo.length <= 50) {
    try {
      sessionStorage.setItem(chave, codigo);
    } catch {
      // A navegação para o carrinho também leva o código na URL.
    }

    document.querySelectorAll('a[href^="/carrinho"]').forEach((link) => {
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
