import { describe, it, expect } from 'vitest'
import { atualizarProdutosDoKit, produtoAtual } from './kitCatalogoAtual'

const catalogo = [
  { id: 1, codigo: '18120668', nome: '715 Wp - TRINA BIFACIAL', preco: 1926.49 },
  { id: 2, codigo: '17701411', nome: 'CFW500 5,00 cv', preco: 5900 },
  { id: 3, codigo: '15288210', nome: 'Região 1 (715 Wp)', preco: 0.76 },
  { id: 4, codigo: '15288210', nome: 'Região 2 (715 Wp)', preco: 0.82 },
  { id: 5, codigo: '15265727', nome: 'MDWP-C40-2', preco: 70 },
]

describe('atualizarProdutosDoKit (cotação aberta no Monte seu Kit)', () => {
  it('troca os produtos guardados pelos do catálogo atual (preço novo)', () => {
    const kd = {
      panel: { id: 99, codigo: '18120668', nome: '715 Wp - TRINA BIFACIAL', preco: 1800.46 },
      inverters: [{ inverter: { codigo: '17701411', nome: 'CFW500 5,00 cv', preco: 5824.19 }, qty: 1 }],
      estruturaKit: { codigo: '15288210', nome: 'Região 2 (715 Wp)', preco: 0.6 },
      breakerSelections: { 'MDWP-C40-2': { codigo: '15265727', nome: 'MDWP-C40-2', preco: 69 } },
      panelQty: 7,
    }
    const r = atualizarProdutosDoKit(kd, catalogo)
    expect(r.panel.preco).toBe(1926.49)
    expect(r.inverters[0].inverter.preco).toBe(5900)
    expect(r.inverters[0].qty).toBe(1)
    expect(r.estruturaKit.nome).toBe('Região 2 (715 Wp)') // SAP repetido: casa pelo nome
    expect(r.breakerSelections['MDWP-C40-2'].preco).toBe(70)
    expect(r.panelQty).toBe(7)
    expect(kd.panel.preco).toBe(1800.46) // não altera o original
  })
  it('produto que saiu do catálogo fica como estava', () => {
    const velho = { codigo: '000', nome: 'Antigo', preco: 10 }
    expect(produtoAtual(velho, catalogo)).toBe(velho)
  })
})
