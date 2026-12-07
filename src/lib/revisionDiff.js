// Item 34: comparar duas revisões de cotação (ex: Rev. 0 × Rev. 1) e
// destacar o que mudou — cada entrada de kitData.revisoes[] já guarda o
// estado completo daquela revisão (itens, total, frete), então comparar
// duas é só um diff por código SAP.
function itemKey(it) {
  return it.codigo_sap || it.produto || it.label
}

// status: 'added' (só em B) | 'removed' (só em A) | 'changed' (qty/preço
// diferentes) | 'same' (idêntico)
export function diffRevisions(revA, revB) {
  const itemsA = revA?.items || []
  const itemsB = revB?.items || []
  const mapA = new Map(itemsA.map(it => [itemKey(it), it]))
  const mapB = new Map(itemsB.map(it => [itemKey(it), it]))
  const keys = new Set([...mapA.keys(), ...mapB.keys()])

  const items = [...keys].map(key => {
    const a = mapA.get(key)
    const b = mapB.get(key)
    if (a && !b) return { key, status: 'removed', a, b: null }
    if (!a && b) return { key, status: 'added', a: null, b }
    // Só quantidade ou preço unitário contam. O total da linha varia alguns
    // centavos entre revisões por causa da distribuição do arredondamento
    // (distributeTotal) — isso não é mudança de verdade e escondia as reais.
    const centavos = v => Math.round(Number(v || 0) * 100)
    const changed = Number(a.qty) !== Number(b.qty) || centavos(a.preco_unit) !== centavos(b.preco_unit)
    return { key, status: changed ? 'changed' : 'same', a, b }
  })

  const totalA = revA?.total_final || 0
  const totalB = revB?.total_final || 0

  return {
    items,
    totalA,
    totalB,
    totalDelta: Math.round((totalB - totalA) * 100) / 100,
    freteA: revA?.frete || '—',
    freteB: revB?.frete || '—',
    freteChanged: (revA?.frete || '—') !== (revB?.frete || '—'),
  }
}

// O kit mudou em relação à cotação salva? (vira revisão nova só se mudou —
// reimprimir/reenviar não deve criar Rev.). Compara itens (rótulo, produto,
// SAP, qtd), total (tolerância de centavos), frete e dados do cliente.
export function revisaoMudou({ itensAntes = [], itensDepois = [], totalAntes = 0, totalDepois = 0,
  freteAntes = '', freteDepois = '', clienteAntes = [], clienteDepois = [] } = {}) {
  const ass = list => JSON.stringify((list || []).map(i =>
    [i.label || '', i.produto || '', String(i.codigo_sap ?? ''), Number(i.qty) || 0]))
  const norm = arr => JSON.stringify((arr || []).map(v => String(v ?? '').trim()))
  return ass(itensAntes) !== ass(itensDepois)
    || Math.abs((Number(totalAntes) || 0) - (Number(totalDepois) || 0)) > 0.05
    || String(freteAntes || '') !== String(freteDepois || '')
    || norm(clienteAntes) !== norm(clienteDepois)
}
