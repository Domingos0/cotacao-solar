import { describe, it, expect } from 'vitest'
import { suporteMicroSap, kitMicroSugerido, MICRO_PERFIS, SUPORTE_MICRO_SAP } from './microEstrutura'

describe('estrutura de kit de microinversor (planilha WEG)', () => {
  it('kit suporte: PLPA no metálico, HR/HSR nos telhados com trilho, nenhum nos outros', () => {
    expect(suporteMicroSap('Metálico')).toBe(SUPORTE_MICRO_SAP.PLPA)
    for (const t of ['Cerâmico', 'Fibromadeira', 'Fibrometálico']) expect(suporteMicroSap(t)).toBe(SUPORTE_MICRO_SAP.TRILHO)
    for (const t of ['Laje', 'Solo', 'Carport', '']) expect(suporteMicroSap(t)).toBe(null)
  })
  it('kit sugerido = do tamanho de módulos de cada micro (M010 = 2, M024 = 4)', () => {
    const kits = [2, 4, 6, 8, 10].map(n => ({ id: n, potencia: n }))
    expect(kitMicroSugerido(kits, 2).potencia).toBe(2)
    expect(kitMicroSugerido(kits, 4).potencia).toBe(4)
    expect(kitMicroSugerido(kits, undefined).potencia).toBe(2)
    expect(kitMicroSugerido([], 4)).toBe(null)
  })
  it('perfis de micro separam normal e 33mm', () => {
    const [normal, mm33] = MICRO_PERFIS
    expect(normal.match('metálico p/ 4 módulos (microinversor)')).toBe(true)
    expect(normal.match('metálico p/ 4 módulos 33mm (microinversor)')).toBe(false)
    expect(mm33.match('metálico p/ 4 módulos 33mm (microinversor)')).toBe(true)
    expect(normal.match('metálico kit perfil 55cm')).toBe(false)
  })
})
