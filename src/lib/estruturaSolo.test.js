import { describe, it, expect } from 'vitest'
import { soloPrecoUnit, soloQtdPar, soloTotal, soloKitDisplayName, itemEstruturaSolo, resolverVarianteSolo, soloFaixaRank, filtrarFaixaSolo } from './estruturaSolo'
import { round2 } from './money'
// Estruturas do catálogo publicado (2026-12-01): todos os tipos de telhado,
// laje, carport e as 54 variantes de solo (preço por Wp).
import ESTRUTURAS from './estruturas.fixture.json'

// Espelho de public.preco_item_catalogo (migration 20261201120000).
// preco = data.preco (cheio, o que o app usa); precoColuna = coluna
// numeric(12,2) que o servidor usa nos demais itens.
function precoServidor(pcp, kitData) {
  if (pcp.precoColuna == null) return null
  const wp = Number(kitData.panel?.potencia)
  if (/solo/i.test(pcp.tipo || '') && wp > 0) return round2(pcp.preco * wp + 3)
  return pcp.precoColuna
}
const rankServidor = (r, panelQty) => soloFaixaRank({ ...r, preco: r.precoColuna }, panelQty)
// save_quote_with_items: 1 linha do catálogo por SAP + nome, a de menor
// solo_faixa_rank; sem match, fica o preço enviado
function salvar(item, kitData) {
  const pcp = ESTRUTURAS
    .filter(r => r.codigo === item.product.codigo && r.nome === item.product.nome)
    .sort((a, b) => rankServidor(a, kitData.panelQty) - rankServidor(b, kitData.panelQty))[0]
  const un = (pcp && precoServidor(pcp, kitData)) ?? item.product.preco
  return round2(un * item.qty)
}
// Mesma ramificação do Monte seu Kit / editor de revisão
const linhaEstrutura = (roofType, kit, panel, qty, panelQty) =>
  roofType === 'Solo' ? itemEstruturaSolo(kit, panel, qty, ESTRUTURAS, panelQty) : { label: 'Estrutura de Fixação', product: kit, qty, unit: 'kit' }
const roofDe = r => (/solo/i.test(r.tipo) ? 'Solo' : r.nome.split(/[ (]/)[0])

const PAINEIS = [
  { potencia: 630, fabricante: 'LONGI' },                    // nome exibido = nome do catálogo
  { potencia: 610, fabricante: 'BYD BIFACIAL [FINAME]' },    // idem, com colchetes
  { potencia: 610, fabricante: 'BYD' },                      // nome diferente
  { potencia: 550, fabricante: 'JINKO' },                    // Wp sem variante
]

describe('estrutura Solo — regra de preço', () => {
  it('preço por unidade = preço/Wp × Wp + 3 e qtd par', () => {
    expect(soloPrecoUnit(0.8, 610)).toBe(491)
    expect(soloQtdPar(7)).toBe(8)
    expect(soloQtdPar(8)).toBe(8)
    expect(soloTotal(0.8, 610, 7)).toBe(3928)
    expect(soloPrecoUnit(null, 610)).toBeNull()
  })
  it('nome exibido troca o Wp/marca pela do módulo', () => {
    expect(soloKitDisplayName({ nome: 'Região 1 - ESP-30-G20 (610 Wp - BYD BIFACIAL [FINAME])' }, { potencia: 630, fabricante: 'LONGI' }))
      .toBe('Região 1 - ESP-30-G20 (630 Wp - LONGI)')
  })
})

describe('todas as estruturas: card = linha do kit = valor salvo', () => {
  const comPreco = ESTRUTURAS.filter(r => r.preco > 0)
  it('fixture cobre todos os tipos', () => {
    const tipos = new Set(comPreco.map(roofDe))
    for (const t of ['Solo', 'Cerâmico', 'Fibromadeira', 'Fibrometálico', 'Metálico', 'Laje', 'Carport']) expect(tipos.has(t)).toBe(true)
  })
  for (const panel of PAINEIS) for (const panelQty of [8, 24]) {
    it(`módulo ${panel.potencia} Wp ${panel.fabricante} · ${panelQty} módulos`, () => {
      const kitData = { panel, panelQty }
      for (const kit of comPreco) {
        const roof = roofDe(kit)
        for (const qty of [1, 7, 12]) {
          const item = linhaEstrutura(roof, kit, panel, qty, panelQty)
          const linha = round2(item.product.preco * item.qty)
          const card = roof === 'Solo' ? soloTotal(resolverVarianteSolo(kit, panel, ESTRUTURAS, panelQty).preco, panel.potencia, qty) : round2(kit.preco * qty)
          const msg = `${kit.nome} · qtd ${qty}`
          expect(card, msg).toBe(linha)
          if (roof === 'Solo') expect(salvar(item, kitData), msg).toBe(linha)
          // demais: servidor usa o preço em centavos da coluna → no máx.
          // meio centavo por unidade de diferença (arredondamento, não o bug)
          else expect(Math.abs(salvar(item, kitData) - linha), msg).toBeLessThanOrEqual(0.005 * item.qty + 0.01)
        }
      }
    })
  }
})

describe('faixa do Solo (até 20 / acima de 20 módulos)', () => {
  const nome = 'Região 1 - ESP-30-G20 (630 Wp - LONGI)'
  const duas = ESTRUTURAS.filter(r => r.nome === nome)
  it('catálogo atual tem as duas faixas com o mesmo nome', () => {
    expect(duas.map(r => r.precoColuna).sort()).toEqual([0.54, 0.77])
  })
  it('até 20 módulos = a mais cara; acima de 20 = a mais barata', () => {
    expect(filtrarFaixaSolo(duas, 20)).toHaveLength(1)
    expect(filtrarFaixaSolo(duas, 20)[0].precoColuna).toBe(0.77)
    expect(filtrarFaixaSolo(duas, 21)[0].precoColuna).toBe(0.54)
  })
  it('soloTier marcado na importação tem prioridade', () => {
    const marcadas = [{ nome, preco: 0.5, soloTier: 'ate20' }, { nome, preco: 0.9, soloTier: 'acima20' }]
    expect(filtrarFaixaSolo(marcadas, 10)[0].preco).toBe(0.5)
    expect(filtrarFaixaSolo(marcadas, 30)[0].preco).toBe(0.9)
  })
  it('salvo com 24 módulos usa a faixa acima de 20', () => {
    const panel = { potencia: 630, fabricante: 'LONGI' }
    const item = itemEstruturaSolo(duas[0], panel, 24, ESTRUTURAS, 24)
    const acima = duas.find(r => r.precoColuna === 0.54)
    expect(item.product.preco).toBe(round2(acima.preco * 630 + 3))
    expect(salvar(item, { panel, panelQty: 24 })).toBe(round2(item.product.preco * 24))
  })
})
