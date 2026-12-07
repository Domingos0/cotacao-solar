// Cotação aberta no Monte seu Kit (revisão, duplicar): o kit_data guarda o
// produto INTEIRO (módulo, inversor, estrutura…) com o preço do dia em que a
// cotação foi feita. O servidor, ao salvar, reprecifica pelo catálogo atual —
// então o resumo mostrava um total e Minhas Cotações outro (ex.: módulo de
// lista anterior). Troca cada produto guardado pelo mesmo produto do
// catálogo atual (SAP + nome; senão mesmo id; senão SAP único). Produto que
// saiu do catálogo fica como estava.

const CAMPOS = ['panel', 'inverter', 'selectedBreaker', 'estruturaKit', 'estruturaKit3',
  'batProduct', 'sgCtrlProduct', 'luna2000Product', 'jbwProduct']

export function produtoAtual(prod, catalogo) {
  if (!prod || typeof prod !== 'object' || !catalogo?.length) return prod
  const cod = prod.codigo != null ? String(prod.codigo) : null
  const mesmoSap = cod ? catalogo.filter(p => String(p.codigo) === cod) : []
  const achado = mesmoSap.find(p => p.nome === prod.nome)
    || (prod.id != null && catalogo.find(p => p.id === prod.id))
    || (mesmoSap.length === 1 ? mesmoSap[0] : null)
  return achado || prod
}

export function atualizarProdutosDoKit(data, catalogo) {
  if (!data || !catalogo?.length) return data
  const out = { ...data }
  for (const campo of CAMPOS) {
    if (out[campo]) out[campo] = produtoAtual(out[campo], catalogo)
  }
  if (Array.isArray(out.inverters)) {
    out.inverters = out.inverters.map(e => (e?.inverter ? { ...e, inverter: produtoAtual(e.inverter, catalogo) } : e))
  }
  if (out.breakerSelections && typeof out.breakerSelections === 'object') {
    out.breakerSelections = Object.fromEntries(
      Object.entries(out.breakerSelections).map(([k, v]) => [k, produtoAtual(v, catalogo)]))
  }
  return out
}
