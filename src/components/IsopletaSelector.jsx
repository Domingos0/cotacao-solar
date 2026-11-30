// Escolha da isopleta de vento com a região de cada uma (NBR 6123,
// aproximado) e a sugerida pela UF do cliente, quando houver.
import { ISOPLETAS, isopletaSugerida } from '../data/isopletas'

export default function IsopletaSelector({ value, onChange, uf, compact = false }) {
  const sugerida = isopletaSugerida(uf)
  return (
    <div>
      <div className={`grid gap-1.5 ${compact ? 'grid-cols-2 sm:grid-cols-3' : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-5'}`}>
        {ISOPLETAS.map(({ v, regiao, ufs }) => {
          const sel = value === v
          return (
            <button
              key={v}
              type="button"
              onClick={() => onChange(v)}
              title={`Estados: ${ufs}`}
              className={`text-left rounded-lg border-2 px-2.5 py-2 transition-all ${
                sel ? 'border-weg-blue bg-weg-blue text-white' : 'border-blue-200 bg-white text-gray-700 hover:border-weg-blue'
              }`}
            >
              <span className="flex items-center justify-between gap-1">
                <span className={`font-bold ${compact ? 'text-xs' : 'text-sm'}`}>{v} m/s</span>
                {sugerida === v && (
                  <span className={`text-[9px] font-bold uppercase px-1.5 py-0.5 rounded ${sel ? 'bg-white/20 text-white' : 'bg-green-100 text-green-700'}`}>
                    sugerida p/ {String(uf).toUpperCase()}
                  </span>
                )}
              </span>
              <span className={`block text-[10px] leading-tight mt-0.5 ${sel ? 'text-white/85' : 'text-gray-500'}`}>{regiao}</span>
            </button>
          )
        })}
      </div>
      <p className="text-[11px] text-gray-400 mt-1">
        Regiões aproximadas (ABNT NBR 6123) — confirme no mapa de isopletas para o local exato da obra.
      </p>
    </div>
  )
}
