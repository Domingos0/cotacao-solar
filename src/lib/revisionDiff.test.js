import { describe, it, expect } from 'vitest'
import { diffRevisions, revisaoMudou } from './revisionDiff'

describe('diffRevisions', () => {
  const revA = {
    revisao: 0,
    total_final: 10000,
    frete: 'FOB',
    items: [
      { codigo_sap: '111', label: 'Módulo', qty: 10, preco_unit: 500, total: 5000 },
      { codigo_sap: '222', label: 'Inversor', qty: 1, preco_unit: 5000, total: 5000 },
    ],
  }
  const revB = {
    revisao: 1,
    total_final: 11000,
    frete: 'Sul',
    items: [
      { codigo_sap: '111', label: 'Módulo', qty: 12, preco_unit: 500, total: 6000 },
      { codigo_sap: '222', label: 'Inversor', qty: 1, preco_unit: 5000, total: 5000 },
      { codigo_sap: '333', label: 'Bateria', qty: 1, preco_unit: 3000, total: 3000 },
    ],
  }

  it('marca item com quantidade/preço diferente como changed', () => {
    const { items } = diffRevisions(revA, revB)
    const modulo = items.find(i => i.key === '111')
    expect(modulo.status).toBe('changed')
  })

  it('marca item igual nas duas revisões como same', () => {
    const { items } = diffRevisions(revA, revB)
    const inversor = items.find(i => i.key === '222')
    expect(inversor.status).toBe('same')
  })

  it('marca item novo (só na revisão B) como added', () => {
    const { items } = diffRevisions(revA, revB)
    const bateria = items.find(i => i.key === '333')
    expect(bateria.status).toBe('added')
  })

  it('marca item removido (só na revisão A) como removed', () => {
    const { items } = diffRevisions(revB, revA)
    const bateria = items.find(i => i.key === '333')
    expect(bateria.status).toBe('removed')
  })

  it('calcula a diferença de total e detecta troca de frete', () => {
    const d = diffRevisions(revA, revB)
    expect(d.totalDelta).toBe(1000)
    expect(d.freteChanged).toBe(true)
  })
})

describe('diffRevisions — centavos de arredondamento', () => {
  it('mesma quantidade e mesmo preço unitário, total diferente em centavos → same', () => {
    const a = { items: [{ codigo_sap: '18592885', label: 'Módulo', qty: 14, preco_unit: 1485.44, total: 20796.16 }] }
    const b = { items: [{ codigo_sap: '18592885', label: 'Módulo', qty: 14, preco_unit: 1485.44, total: 20796.13 }] }
    expect(diffRevisions(a, b).items[0].status).toBe('same')
  })
  it('preço unitário diferente → changed', () => {
    const a = { items: [{ codigo_sap: '1', label: 'X', qty: 1, preco_unit: 100, total: 100 }] }
    const b = { items: [{ codigo_sap: '1', label: 'X', qty: 1, preco_unit: 100.5, total: 100.5 }] }
    expect(diffRevisions(a, b).items[0].status).toBe('changed')
  })
})

describe('revisaoMudou', () => {
  const itens = [{ label: 'Módulo', produto: 'LONGI 630', codigo_sap: '1', qty: 8 }, { label: 'Minidisjuntor CA', produto: 'MDWP-C40-2', codigo_sap: 2, qty: 1 }]
  const base = { itensAntes: itens, itensDepois: itens.map(i => ({ ...i, preco_unit: 99 })), totalAntes: 1000, totalDepois: 1000.03,
    freteAntes: 'FOB', freteDepois: 'FOB', clienteAntes: ['João', 'PA', null], clienteDepois: ['João', 'PA', ''] }
  it('nada mudou (preço/centavos/SAP número×texto não contam)', () => {
    expect(revisaoMudou(base)).toBe(false)
  })
  it('mudou qtd, item, frete, total ou cliente', () => {
    expect(revisaoMudou({ ...base, itensDepois: [{ ...itens[0], qty: 9 }, itens[1]] })).toBe(true)
    expect(revisaoMudou({ ...base, itensDepois: [itens[0], { ...itens[1], produto: 'MDWP-C50-2' }] })).toBe(true)
    expect(revisaoMudou({ ...base, freteDepois: 'CIF Norte' })).toBe(true)
    expect(revisaoMudou({ ...base, totalDepois: 1100 })).toBe(true)
    expect(revisaoMudou({ ...base, clienteDepois: ['Maria', 'PA', ''] })).toBe(true)
  })
})
