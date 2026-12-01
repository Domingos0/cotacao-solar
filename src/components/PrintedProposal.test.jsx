import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import PrintedProposal, { ehEstruturaSolo } from './PrintedProposal'
import { buildProposal } from '../lib/proposal'

const itens = [
  { label: 'Módulo Fotovoltaico', produto: 'LONGI 630', codigo_sap: '1', qty: 23, unit: 'un', preco_unit: 700 },
  { label: 'Estrutura de Fixação', produto: 'Região 1 - ESP-30-G20 (630 Wp - LONGI)', codigo_sap: '15288210', qty: 24, unit: 'un', preco_unit: 488.1 },
]

describe('proposta impressa — estrutura de solo', () => {
  it('reconhece a linha de solo e não as de telhado', () => {
    expect(ehEstruturaSolo(itens[1])).toBe(true)
    expect(ehEstruturaSolo({ label: 'Estrutura de Fixação', produto: 'Cerâmico kit p/ 4 módulos (30-C-HR-HI-A-3-2080-M)' })).toBe(false)
  })
  it('mostra como no card do Monte seu Kit: Estrutura Solo e mesa dupla', () => {
    const p = buildProposal({ items: itens, totalFinal: 27814.4 })
    const html = renderToStaticMarkup(<PrintedProposal proposal={p} />)
    expect(html).toContain('Estrutura Solo')
    expect(html).toContain('23 módulos → 24 un. (mesa dupla)')
  })
})
