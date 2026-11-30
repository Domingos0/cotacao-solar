import { describe, it, expect } from 'vitest'
import { ISOPLETAS, isopletaSugerida } from './isopletas'

describe('isopletas por região', () => {
  it('as 5 isopletas têm região descrita', () => {
    expect(ISOPLETAS.map(i => i.v)).toEqual([30, 35, 40, 45, 50])
    expect(ISOPLETAS.every(i => i.regiao && i.ufs)).toBe(true)
  })
  it('sugere a isopleta típica pela UF (maiúscula ou minúscula)', () => {
    expect(isopletaSugerida('PA')).toBe(30)
    expect(isopletaSugerida('ma')).toBe(30)
    expect(isopletaSugerida('BA')).toBe(35)
    expect(isopletaSugerida('SP')).toBe(40)
    expect(isopletaSugerida('SC')).toBe(45)
    expect(isopletaSugerida('')).toBe(null)
    expect(isopletaSugerida('XX')).toBe(null)
  })
})
