// Estrutura de SOLO: no catálogo o preço é POR Wp (as variantes por região e
// módulo têm todas o SAP 15288210). Regra única usada no Monte seu Kit, no
// editor de revisão e espelhada no servidor (preco_item_catalogo, migration
// 20261201120000) — se mudar aqui, mude lá também:
//   preço por unidade = preço/Wp × Wp do módulo + R$ 3,00
//   quantidade cobrada = par (mesa dupla; ímpar arredonda pra cima)
import { round2 } from './money'

export const SOLO_ACRESCIMO_UN = 3

export const isEstruturaSolo = (roofType, kit) =>
  roofType === 'Solo' || /solo/i.test(kit?.tipo || '')

export function soloQtdPar(qty) {
  const n = Math.max(1, Math.ceil(Number(qty) || 1))
  return n % 2 === 0 ? n : n + 1
}

// Preço por unidade (null quando falta preço/Wp ou a potência do módulo)
export function soloPrecoUnit(precoWp, panelWp) {
  const p = Number(precoWp), w = Number(panelWp)
  if (!(p > 0) || !(w > 0)) return null
  return round2(p * w + SOLO_ACRESCIMO_UN)
}

export function soloTotal(precoWp, panelWp, qty) {
  const un = soloPrecoUnit(precoWp, panelWp)
  return un == null ? null : round2(un * soloQtdPar(qty))
}

// Nome exibido: troca o "(610 Wp - MARCA)" do nome cadastrado pelo módulo
// realmente escolhido (o nome da variante traz o módulo de quando o SKU foi
// criado e ficava preso na referência antiga ao trocar de módulo)
export function soloKitDisplayName(kit, panel) {
  if (!kit?.nome) return kit?.nome
  if (!panel?.potencia) return kit.nome
  const brand = (panel.fabricante || '').trim()
  const wpBrandText = `${panel.potencia} Wp${brand ? ` - ${brand}` : ''}`
  if (/\(\s*\d+([.,]\d+)?\s*wp\b/i.test(kit.nome)) {
    return kit.nome.replace(/\(\s*\d+([.,]\d+)?\s*wp\b[^)]*\)/i, `(${wpBrandText})`)
  }
  return kit.nome
}

// Faixa de preço: a planilha WEG traz cada variante duas vezes, "até 20
// módulos" e "Acima de 20 módulos" (mesmo SAP e nome, preço/Wp diferente).
// A importação marca soloTier; catálogo antigo sem a marca → entre as linhas
// de mesmo nome, a mais cara é a "até 20" (assim na planilha).
// Espelho de public.solo_faixa_rank (migration 20261201120000): menor = escolhida.
export const soloFaixaPara = panelQty => (Number(panelQty) > 20 ? 'acima20' : 'ate20')

export function soloFaixaRank(p, panelQty) {
  const alvo = soloFaixaPara(panelQty)
  if (p?.soloTier === alvo) return 0
  if (p?.soloTier) return 1000
  const preco = Number(p?.preco) || 0
  return 10 + (alvo === 'acima20' ? preco : -preco)
}

export function escolherFaixaSolo(candidatos, panelQty) {
  return [...(candidatos || [])].sort((a, b) => soloFaixaRank(a, panelQty) - soloFaixaRank(b, panelQty))[0] || null
}

// Lista de kits Solo com 1 linha por nome (a da faixa certa) — antes os
// cards apareciam em dobro, iguais, com preços diferentes.
export function filtrarFaixaSolo(kits, panelQty) {
  const grupos = new Map()
  for (const k of kits || []) grupos.set(k.nome, [...(grupos.get(k.nome) || []), k])
  return [...grupos.values()].map(g => escolherFaixaSolo(g, panelQty))
}

// Variante do catálogo que vale pro módulo e a quantidade escolhidos: a de
// mesmo SAP cujo nome é o nome exibido, na faixa certa. Ex.: kit guardado
// "(610 Wp - BYD …)" e módulo trocado pra LONGI 630 → vale a variante
// "(630 Wp - LONGI)" — é o que o servidor cobra ao salvar (casa SAP + nome +
// faixa). Sem variante no catálogo, fica o próprio kit.
export function resolverVarianteSolo(kit, panel, catalogo = [], panelQty) {
  if (!kit) return kit
  const nome = soloKitDisplayName(kit, panel)
  const cands = (catalogo || []).filter(p => p && p.codigo === kit.codigo && p.nome === nome)
  return cands.length ? escolherFaixaSolo(cands, panelQty) : kit
}

// Linha "Estrutura de Fixação" do Solo já precificada por unidade
export function itemEstruturaSolo(kit0, panel, qty, catalogo = [], panelQty) {
  const kit = resolverVarianteSolo(kit0, panel, catalogo, panelQty)
  const wp = panel?.potencia || 1
  return {
    label: 'Estrutura de Fixação',
    product: {
      ...kit,
      nome: soloKitDisplayName(kit, panel),
      preco: soloPrecoUnit(kit.preco, wp) || 0,
      precoFrete: soloPrecoUnit(kit.precoFrete || kit.preco, wp) || 0,
    },
    qty: soloQtdPar(qty),
    unit: 'un',
  }
}
