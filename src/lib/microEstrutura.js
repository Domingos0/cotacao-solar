// Estrutura de kit de MICROINVERSOR, igual à planilha WEG "Montar Kit -
// Microinversor": no telhado metálico usa os kits próprios
// "Metálico p/ N Módulos (Microinversor)" (normal ou 33mm), um por
// microinversor, do tamanho de módulos de cada micro (M010 = 2, M024 = 4); e
// entra 1 "KIT SUPORTE FIX … SIW100G" por microinversor (PLPA no metálico,
// HR/HSR nos telhados com trilho). Usado no Monte seu Kit e no editor de revisão.

export const SUPORTE_MICRO_SAP = {
  PLPA:   '17673518', // KIT SUPORTE FIX PLPA SIW100G — telhado metálico
  TRILHO: '17702839', // KIT SUPORTE FIX HR/HSR SIW100G — telhados com trilho HR/HSR
}

// Perfis do telhado metálico exclusivos do micro (vêm antes dos comuns)
export const MICRO_PERFIS = [
  { key: 'micro',   label: 'Microinversor',      match: nl => nl.includes('(microinversor)') && !nl.includes('33mm') },
  { key: 'micro33', label: 'Microinversor 33mm', match: nl => nl.includes('(microinversor)') && nl.includes('33mm') },
]

export const isMicroKitEstrutura = nome => /\(microinversor\)/i.test(nome || '')

// SAP do kit suporte por tipo de telhado (null = esse telhado não usa)
export function suporteMicroSap(roofType) {
  if (roofType === 'Metálico') return SUPORTE_MICRO_SAP.PLPA
  if (['Cerâmico', 'Fibromadeira', 'Fibrometálico'].includes(roofType)) return SUPORTE_MICRO_SAP.TRILHO
  return null
}

// Kit sugerido: o do tamanho de módulos de cada micro (entradas); senão o 1º
export function kitMicroSugerido(kits, entradas) {
  return (kits || []).find(k => Number(k.potencia) === Number(entradas)) || (kits || [])[0] || null
}
