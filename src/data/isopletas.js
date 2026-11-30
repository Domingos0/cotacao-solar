// Isopletas de vento (velocidade básica V0, m/s) — ABNT NBR 6123.
// Regiões APROXIMADAS: as linhas do mapa cortam estados no meio, então isso
// é só um guia rápido; o projeto deve conferir o mapa pro local exato.
export const ISOPLETAS = [
  { v: 30, regiao: 'Norte e maior parte do Nordeste', ufs: 'AM, PA, AP, RR, AC, RO, MA, PI, CE' },
  { v: 35, regiao: 'Centro-Oeste, BA, TO, norte de MG e litoral do NE', ufs: 'GO, DF, MT, TO, BA, RN, PB, PE, AL, SE, MG' },
  { v: 40, regiao: 'Sudeste, MS e norte do PR', ufs: 'SP, RJ, ES, MS, sul de MG' },
  { v: 45, regiao: 'Sul: PR, SC e norte do RS', ufs: 'PR, SC, norte do RS' },
  { v: 50, regiao: 'Sul e oeste do RS', ufs: 'RS (sul/oeste)' },
]

const POR_UF = {
  AM: 30, PA: 30, AP: 30, RR: 30, AC: 30, RO: 30, MA: 30, PI: 30, CE: 30,
  RN: 35, PB: 35, PE: 35, AL: 35, SE: 35, BA: 35, TO: 35, GO: 35, DF: 35, MT: 35, MG: 35,
  SP: 40, RJ: 40, ES: 40, MS: 40,
  PR: 45, SC: 45,
  RS: 45,
}

// Isopleta típica do estado (aproximada) — null se a UF não for conhecida
export function isopletaSugerida(uf) {
  return POR_UF[String(uf || '').toUpperCase()] || null
}
