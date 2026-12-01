import { useState, useMemo, useRef, useEffect, Fragment } from 'react'
import { createPortal } from 'react-dom'
import * as XLSX from 'xlsx'
import { useProducts } from '../context/ProductsContext'
import { useAuth } from '../context/AuthContext'
import { supabase } from '../lib/supabase'
import { CATEGORIES, KIT_ROLE, assignKitRole, products as defaultProducts, fixedProducts } from '../data/products'
import { MOTIVOS_PERDA } from '../data/motivosPerda'
import { getProductImage, guessCategoria } from '../data/productImages'
import { getInverterSpecs } from '../data/inverterSpecs'
import { upsertDatasheet, importDatasheetsFromRows, uploadDatasheetFile } from '../lib/datasheets'
import { planDatasheetImport } from '../lib/datasheetImport'
import {
  listPromoKits, upsertPromoKit, deletePromoKit, listPromoRegioes, upsertPromoRegiao,
  uploadPromoFolder, getPromoStatus, PROMO_STATUS_LABELS, PROMO_REGIOES_KEYS,
} from '../lib/promoKits'
import { round2, computeTotalFinal } from '../lib/money'
import { checkUnifyCnpj, groupQuotesByClient } from '../lib/unifyQuotes'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { parseStockPdfLines, produtosParaRevisar, diasAtePrevisao, textoAlertaPrevisao } from '../lib/stockForecast'
import kitCompositions from '../data/kitCompositions.json'
import { InlineEditor, UnifiedProposalModal } from './MinhasCotacoesPage'
import QuotesCompareModal from '../components/QuotesCompareModal'
import ListaNovaModal, { ListaNovaBadge } from '../components/ListaNovaPreview'
import { loadListaInfo, listaDesatualizada } from '../lib/listaPrecos'
import { isUnificada, unificadaAtiva, numerosOrigem, textoFechamento, textoCancelada } from '../lib/unificada'
import {
  getNotifySettings, saveNotifySettings, getRemoteNotifySettings, sendWhatsApp, sendEmail,
  notifyClienteApproved, notifyDescontoAprovado, notifyDescontoRecusado, notifyKitStatusChanged,
  notifyPrecoTravado, notifyFeedbackResolvido,
} from '../lib/notify'
import { listFeedbacks, resolveFeedback } from '../lib/feedback'
import { pathForPage } from '../lib/routing'
import { fmtLocalDate } from '../lib/dates'
import ProposalOutput from '../components/ProposalOutput'
import { proposalFromQuote } from '../lib/proposal'
import RevisionCompareModal from '../components/RevisionCompareModal'
import {
  LogOut, Plus, Trash2, Edit3, Check, X, RefreshCw,
  Printer, Search, ChevronDown, ChevronUp, AlertTriangle, Save,
  FileText, Download, ArrowUpFromLine, Info, Truck,
  Users, Package, LayoutList, LayoutGrid, List, LayoutDashboard, Clock, CheckCircle2, XCircle,
  BadgePercent, Bell, MessageCircle, Mail, Eye, EyeOff,
  TrendingUp, Zap, Sun, DollarSign, Activity,
  UserCheck, UserX, Building2, Phone, AtSign, CalendarDays,
  MessageSquare, Star, Copy, GitCompare, Flame, Layers, CheckSquare, Square,
} from 'lucide-react'

const ALL_CATEGORIES = Object.values(CATEGORIES)

// Única fonte de verdade pro rótulo de status de cotação — usado tanto na
// lista principal (Cotações) quanto no feed "Atividade recente" do
// Dashboard. Antes, o Dashboard tinha sua própria versão truncada (só 4 dos
// 11 status possíveis), com "Recusada" como fallback silencioso pra
// QUALQUER outro status — uma cotação "Kit Fechado"/"Implantado"/"Faturado"
// aparecia errada como "Recusada" no feed do Dashboard, enquanto a lista de
// Cotações mostrava o status certo. Mesmo bug noutra tela = a mesma
// cotação parecendo ter dois status diferentes dependendo de onde se olha.
const QUOTE_STATUS_LABEL = {
  rascunho: 'Rascunho', enviada: 'Em análise', em_analise: 'Em análise',
  aguardando_desconto: 'Aguardando desconto',
  aprovada: 'Aprovada', recusada: 'Recusada',
  fechado: 'Kit Fechado', implantado: 'Pedido Implantando',
  faturado: 'Pedido Faturado', em_transporte: 'Em Transporte', perdida: 'Perdida',
}
const QUOTE_STATUS_CLS = {
  rascunho: 'bg-gray-100 text-gray-500',
  enviada: 'bg-blue-100 text-blue-700', em_analise: 'bg-blue-100 text-blue-700',
  aguardando_desconto: 'bg-yellow-100 text-yellow-700',
  aprovada: 'bg-green-100 text-green-700',
  recusada: 'bg-red-100 text-red-600',
  fechado: 'bg-orange-100 text-orange-700',
  implantado: 'bg-indigo-100 text-indigo-700',
  faturado: 'bg-sky-100 text-sky-700',
  em_transporte: 'bg-emerald-100 text-emerald-700',
  perdida: 'bg-red-100 text-red-600',
}

const EMPTY_PRODUCT = {
  nome: '', codigo: '', modelo: '', categoria: CATEGORIES.MODULOS,
  tipo: '', fabricante: 'WEG', potencia: '', unidadePotencia: 'kW',
  tensao: '', fase: '', preco: '', estoque: 'Disponível', estoque_previsao: '', descricao: '',
  datasheetUrl: '',
}

// ─── Excel Parser ─────────────────────────────────────────────────────────────
// Planilha "Composição Preços" — estrutura de colunas (0-indexado):
//   A[0] = Nome do produto        B[1] = Tipo/Descrição
//   C[2] = Item SAP               D[3] = Preço Unitário (R$)
//   E[4] = Unitário c/ Frete      F[5] = Potência (Wp ou kW)
//   G[6] = R$/Wp ou Disjuntor     H[7] = Fabricante ou Entradas
//   I[8] = Área ou Garantia
// Linha de cabeçalho de seção: row[0]=nome da seção, row[2]="Item SAP" (texto)
// Linha de produto: row[2]=código SAP numérico (7-8 dígitos)

function mapSectionToCategory(name) {
  if (!name) return ''
  const n = name.toLowerCase()
  // Checa categorias específicas ANTES do catch-all de "acessório" — esse
  // termo é genérico o bastante pra aparecer em títulos de seção de outras
  // categorias (ex: "Proteção e Acessórios"), e como estava antes, qualquer
  // uma dessas caía no bucket de inversor antes de chegar na checagem certa.
  if (n.includes('módulo') || n.includes('modulo'))    return CATEGORIES.MODULOS
  if (n.includes('bombeamento'))                        return CATEGORIES.INVERSORES_BOMBEAMENTO
  if (n.includes('smart home'))                         return CATEGORIES.SMART_HOME
  if (n.includes('bater'))                              return CATEGORIES.BATERIAS
  if (n.includes('recarga') || n.includes('elétrico'))  return CATEGORIES.ESTACOES_RECARGA
  if (n.includes('mc4') || n.includes('cabo cc') || n.includes('conector')) return CATEGORIES.CABOS_CONECTORES
  if (n.includes('avulso'))                             return CATEGORIES.ESTRUTURAS_AVULSOS
  if (n.includes('estrutura'))                          return CATEGORIES.ESTRUTURAS
  if (n.includes('proteç') || n.includes('protec'))     return CATEGORIES.PROTECAO
  if (n.includes('monitor'))                            return CATEGORIES.MONITORAMENTO
  if (n.includes('otimizador'))                         return CATEGORIES.OTIMIZADOR
  if (n.includes('capacitor') || n.includes('banco'))   return CATEGORIES.CAPACITORES
  if (n.includes('inversor') || n.includes('acessório') || n.includes('acessorio')) return '__INV__'
  return name
}

function mapInversorCat(tipo) {
  if (!tipo) return null
  const t = tipo.toLowerCase()
  if (/micro[\s-]?inversor/i.test(t))           return CATEGORIES.MICROINVERSORES
  if (/monof[áa]sico/i.test(t))                 return CATEGORIES.INVERSORES_MONO
  if (/trif[áa]sico/i.test(t))                  return CATEGORIES.INVERSORES_TRI
  if (/bombeamento|bomba/i.test(t))              return CATEGORIES.INVERSORES_BOMBEAMENTO
  if (/monitoramento/i.test(t))                  return CATEGORIES.MONITORAMENTO
  if (/otimizador/i.test(t))                     return CATEGORIES.OTIMIZADOR
  if (/controlador|cabine|multimedidor|quadro de transfer/i.test(t)) return CATEGORIES.BATERIAS
  return null
}

// Tenta extrair número de uma célula (string "R$ 1.370,36" ou número 1370.36)
function toNum(cell) {
  if (cell == null) return NaN
  if (typeof cell === 'number') return cell
  const s = String(cell).replace(/R\$\s*/g, '').replace(/\./g, '').replace(',', '.').trim()
  return parseFloat(s)
}

function parseComposicaoPrecos(workbook, mustIncludeSAPs = new Set()) {
  // Localiza a aba pelo nome
  const sheetName = workbook.SheetNames.find(n =>
    /composição|composicao|composiçao/i.test(n)
  ) || workbook.SheetNames.find(n => n.toLowerCase().includes('preço') || n.toLowerCase().includes('preco'))
  if (!sheetName) throw new Error(`Aba "Composição Preços" não encontrada. Abas disponíveis: ${workbook.SheetNames.join(', ')}`)

  const sheet = workbook.Sheets[sheetName]
  // raw:false converte datas e strings com R$; usamos raw:true para números puros
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: null, raw: true })

  // ── Auto-detecta layout de colunas ────────────────────────────────────────
  // Layout padrão: A[0]=Nome, B[1]=Tipo, C[2]=SAP, D[3]=Preço, E[4]=Frete
  // Algumas tabelas mensais usam A[0]=Nome, B[1]=SAP, C[2]=Tipo (coluna SAP deslocada)
  let iSAP = 2, iTipo = 1
  for (let i = 0; i < Math.min(20, rows.length); i++) {
    const row = rows[i]
    if (!row) continue
    const si = row.findIndex(c => c != null && /^item\s*sap$/i.test(String(c).trim()))
    if (si < 0) continue
    iSAP = si
    for (let j = 0; j < row.length; j++) {
      if (j === si) continue
      const lbl = row[j]?.toString().trim().toLowerCase() || ''
      if (lbl === 'tipo' || lbl === 'descrição' || lbl === 'descricao') { iTipo = j; break }
    }
    break
  }

  const products = []
  let currentCat = ''
  let soloTier = null   // estrutura solo: faixa "até 20" / "Acima de 20 módulos" (col F)
  let tableName = null
  let nextId = Date.now()

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row || row.length === 0) continue

    const colA = row[0]?.toString().trim() || ''
    const colSAP = row[iSAP]?.toString().trim() || ''

    // ── Cabeçalho de seção: coluna SAP contém "Item SAP" (texto literal) ──
    if (/^item\s*sap$/i.test(colSAP)) {
      currentCat = mapSectionToCategory(colA)
      soloTier = null
      // Tenta capturar o nome da tabela em colunas à direita (col I-N)
      if (!tableName) {
        for (let ci = 8; ci <= 16; ci++) {
          const v = row[ci]?.toString().trim()
          if (v && v.length > 5 && /lista|tabela|\d{4}|R\d|janeiro|fevereiro|março|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro/i.test(v)) {
            tableName = v; break
          }
        }
      }
      continue
    }

    // ── Linha de produto: coluna SAP é código numérico ──
    const sapRaw = row[iSAP]
    if (sapRaw == null) continue
    const sapNum = typeof sapRaw === 'number' ? sapRaw : parseFloat(String(sapRaw).replace(/\D/g, ''))
    if (isNaN(sapNum) || sapNum <= 0) continue
    const sap = Math.round(sapNum).toString()
    if (sap.length < 7 || sap.length > 9) continue  // SAP WEG = 7-8 dígitos

    if (!colA) continue  // sem nome, pula

    const tipo  = row[iTipo]?.toString().trim() || ''
    const preco = toNum(row[3])
    if (isNaN(preco) || preco <= 0) continue

    // Pula linhas de preço por Wp/Wc (estrutura solo): preço < 5 → R$/unidade
    // Exceção: SAPs de fixedProducts sempre importados independente do preço
    if (preco < 5 && !mustIncludeSAPs.has(sap)) continue

    // Solo: a col F marca o início de cada faixa ("até 20 módulos" e
    // "Acima de 20 módulos") e fica vazia nas linhas seguintes do bloco
    if (typeof row[5] === 'string') {
      if (/at[ée]\s*20/i.test(row[5])) soloTier = 'ate20'
      else if (/acima\s*de\s*20/i.test(row[5])) soloTier = 'acima20'
    }

    const precoFrete = toNum(row[4])
    const potRaw     = typeof row[5] === 'number' ? row[5] : toNum(row[5])
    const potencia   = !isNaN(potRaw) && potRaw > 0 ? potRaw : null

    // Resolve categoria final
    let cat = currentCat
    const isInvSection = currentCat === '__INV__' || currentCat === CATEGORIES.INVERSORES_BOMBEAMENTO
    if (cat === '__INV__') {
      cat = mapInversorCat(tipo) || CATEGORIES.INVERSORES_MONO
    }
    if (!cat) cat = 'Outros'

    // Unidade de potência
    const unidPot = cat === CATEGORIES.MODULOS        ? 'Wp'
                  : cat === CATEGORIES.CAPACITORES     ? 'kVAr'
                  : potencia                           ? 'kW' : ''

    // Col G (row[6]): Disjuntor Eq. para inversores / R$/Wp para módulos
    const colG = row[6]?.toString().trim() || ''

    // Col H (row[7]): Entradas (numérico) para inversores / Fabricante (texto) para módulos
    const colH = row[7]?.toString().trim() || ''
    const colHNum = parseFloat(colH)
    const isInversor = [CATEGORIES.INVERSORES_MONO, CATEGORIES.INVERSORES_TRI,
                        CATEGORIES.MICROINVERSORES, CATEGORIES.INVERSORES_BOMBEAMENTO].includes(cat)

    const entradas  = (isInversor && !isNaN(colHNum) && colHNum > 0 && colHNum < 100) ? Math.round(colHNum) : null
    const disjuntor = (isInversor && /^(MDWP|MDWH|DWB|FUSIVEL)/i.test(colG)) ? colG : null
    const fabricante = (!isInversor && !/^\d+$/.test(colH) && colH) ? colH : 'WEG'

    const produto = {
      id:              nextId++,
      codigo:          sap,
      nome:            colA,
      modelo:          colA,
      categoria:       cat,
      tipo,
      fabricante,
      potencia,
      unidadePotencia: unidPot,
      preco:           preco,
      precoFrete:      (!isNaN(precoFrete) && precoFrete > 0 ? precoFrete : preco),
      estoque:         'Disponível',
      descricao:       [tipo, potencia ? `${potencia} ${unidPot}` : ''].filter(Boolean).join(' — '),
      specs:           { ...(potencia ? { Potência: `${potencia} ${unidPot}` } : {}), Tipo: tipo },
    }
    if (/solo/i.test(tipo) && soloTier) produto.soloTier = soloTier
    if (entradas  != null) produto.entradas  = entradas
    if (disjuntor != null) produto.disjuntor = disjuntor

    // kitRole atribuído dinamicamente (igual ao products.js)
    produto.kitRole = assignKitRole(produto)

    products.push(produto)
  }

  if (products.length === 0) {
    const sample = rows.slice(0, 10).map((r, i) => `[${i}] SAP[${iSAP}]=${r?.[iSAP]} A=${r?.[0]}`).join('\n')
    throw new Error(`Nenhum produto encontrado. Verifique se a aba é "Composição Preços".\n\nColuna SAP detectada: índice ${iSAP}\nPrimeiras linhas:\n${sample}`)
  }

  return { products, tableName }
}

// ─── Import Modal ─────────────────────────────────────────────────────────────
function ImportModal({ onClose, onImport }) {
  const [step, setStep]       = useState('pick')   // pick | preview | done
  const [error, setError]     = useState(null)
  const [loading, setLoading] = useState(false)
  const [parsed, setParsed]   = useState(null)      // { products, tableName }
  const [mode, setMode]       = useState('prices')  // 'prices' | 'full'
  const fileRef               = useRef()

  const handleFile = async (file) => {
    if (!file) return
    setError(null); setLoading(true)
    try {
      const buf = await file.arrayBuffer()
      const wb  = XLSX.read(buf, { type: 'array' })
      const fixedSAPs = new Set(fixedProducts.map(f => f.codigo))
      const result = parseComposicaoPrecos(wb, fixedSAPs)
      if (result.products.length === 0) throw new Error('Nenhum produto encontrado na planilha.')
      setParsed(result)
      setStep('preview')
    } catch (e) {
      setError(e.message || 'Erro ao ler o arquivo.')
    } finally {
      setLoading(false)
    }
  }

  const handleDrop = (e) => {
    e.preventDefault()
    const file = e.dataTransfer.files[0]
    if (file) handleFile(file)
  }

  const handleConfirm = () => {
    if (!parsed) return
    onImport(parsed, mode)
    setStep('done')
  }

  // Stats for preview
  const stats = useMemo(() => {
    if (!parsed) return null
    const cats = {}
    parsed.products.forEach(p => { cats[p.categoria] = (cats[p.categoria] || 0) + 1 })
    return { total: parsed.products.length, cats }
  }, [parsed])

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="bg-weg-blue text-white px-6 py-4 rounded-t-2xl flex items-center justify-between">
          <h3 className="font-bold flex items-center gap-2 text-lg">
            <ArrowUpFromLine size={20} /> Importar Nova Tabela de Preços
          </h3>
          <button onClick={onClose} className="p-1.5 rounded-full hover:bg-white/20"><X size={18} /></button>
        </div>

        <div className="p-6">
          {/* STEP: pick file */}
          {step === 'pick' && (
            <div className="space-y-5">
              <p className="text-sm text-gray-600">
                Selecione o arquivo <strong>.xlsx</strong> da tabela WEG. O sistema vai ler a aba
                <code className="mx-1 bg-gray-100 px-1.5 py-0.5 rounded text-xs font-mono">Composição Preços</code>
                e extrair todos os produtos com código SAP e preço.
              </p>

              {/* Drop zone */}
              <div
                onDrop={handleDrop}
                onDragOver={e => e.preventDefault()}
                onClick={() => fileRef.current?.click()}
                className="border-2 border-dashed border-weg-blue/40 rounded-2xl p-10 text-center cursor-pointer hover:border-weg-blue hover:bg-blue-50 transition-all group"
              >
                <div className="text-5xl mb-3">📊</div>
                <p className="font-semibold text-gray-700 group-hover:text-weg-blue">
                  Arraste o arquivo aqui ou clique para selecionar
                </p>
                <p className="text-sm text-gray-400 mt-1">Formatos aceitos: .xlsx, .xls</p>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".xlsx,.xls"
                  className="hidden"
                  onChange={e => handleFile(e.target.files[0])}
                />
              </div>

              {loading && (
                <div className="flex items-center justify-center gap-3 py-4 text-weg-blue">
                  <div className="w-5 h-5 border-2 border-weg-blue border-t-transparent rounded-full animate-spin" />
                  <span className="text-sm font-medium">Lendo planilha…</span>
                </div>
              )}

              {error && (
                <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-start gap-2 text-sm text-red-700">
                  <AlertTriangle size={16} className="shrink-0 mt-0.5" /> {error}
                </div>
              )}

              <div className="bg-blue-50 rounded-xl p-4 flex items-start gap-2 text-sm text-blue-800">
                <Info size={15} className="shrink-0 mt-0.5 text-weg-blue" />
                <span>O arquivo não precisa ter todas as abas — apenas <strong>Composição Preços</strong> é lida.</span>
              </div>
            </div>
          )}

          {/* STEP: preview */}
          {step === 'preview' && parsed && stats && (
            <div className="space-y-5">
              {/* File result */}
              <div className="bg-green-50 border border-green-200 rounded-xl p-4">
                <div className="flex items-center gap-2 mb-2">
                  <Check size={18} className="text-green-600" />
                  <span className="font-bold text-green-800">Planilha lida com sucesso</span>
                </div>
                {parsed.tableName && (
                  <p className="text-sm text-green-700">
                    Tabela detectada: <strong>{parsed.tableName}</strong>
                  </p>
                )}
                <p className="text-sm text-green-700 mt-0.5">
                  <strong>{stats.total} produtos</strong> encontrados na aba Composição Preços
                </p>
              </div>

              {/* Category breakdown */}
              <div>
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Produtos por categoria</p>
                <div className="grid grid-cols-2 gap-1.5">
                  {Object.entries(stats.cats).sort(([,a],[,b]) => b-a).map(([cat, count]) => (
                    <div key={cat} className="flex justify-between items-center bg-gray-50 rounded-lg px-3 py-1.5 text-sm">
                      <span className="text-gray-600 truncate">{cat}</span>
                      <span className="font-bold text-weg-blue ml-2 shrink-0">{count}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Import mode */}
              <div>
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Modo de importação</p>
                <div className="space-y-2">
                  <label className={`flex items-start gap-3 p-4 rounded-xl border-2 cursor-pointer transition-all ${mode === 'prices' ? 'border-weg-blue bg-blue-50' : 'border-gray-200 hover:border-gray-300'}`}>
                    <input type="radio" name="mode" value="prices" checked={mode === 'prices'} onChange={() => setMode('prices')} className="mt-0.5" />
                    <div>
                      <p className="font-semibold text-gray-900">Atualizar apenas preços</p>
                      <p className="text-xs text-gray-500 mt-0.5">
                        Produtos já cadastrados têm seus preços atualizados. Produtos novos são adicionados. Edições manuais de outros campos são preservadas.
                      </p>
                    </div>
                  </label>
                  <label className={`flex items-start gap-3 p-4 rounded-xl border-2 cursor-pointer transition-all ${mode === 'full' ? 'border-weg-orange bg-orange-50' : 'border-gray-200 hover:border-gray-300'}`}>
                    <input type="radio" name="mode" value="full" checked={mode === 'full'} onChange={() => setMode('full')} className="mt-0.5" />
                    <div>
                      <p className="font-semibold text-gray-900 flex items-center gap-1.5">
                        Substituir catálogo completo
                        <span className="text-[10px] bg-orange-200 text-orange-800 px-1.5 py-0.5 rounded-full font-semibold">Atenção</span>
                      </p>
                      <p className="text-xs text-gray-500 mt-0.5">
                        Todo o catálogo é substituído pelos dados da planilha. Produtos adicionados manualmente serão removidos.
                      </p>
                    </div>
                  </label>
                </div>
              </div>

              <div className="flex gap-3 pt-2 border-t border-gray-100">
                <button onClick={handleConfirm} className="flex-1 btn-primary py-3 flex items-center justify-center gap-2">
                  <ArrowUpFromLine size={16} /> Confirmar importação
                </button>
                <button onClick={() => { setStep('pick'); setParsed(null) }} className="btn-outline px-5 py-3">
                  Voltar
                </button>
              </div>
            </div>
          )}

          {/* STEP: done */}
          {step === 'done' && (
            <div className="text-center py-8 space-y-4">
              <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto">
                <Check size={32} className="text-green-600" />
              </div>
              <h3 className="text-xl font-bold text-gray-900">Tabela importada com sucesso!</h3>
              <p className="text-gray-500 text-sm">
                {stats?.total} produtos foram carregados no catálogo.
              </p>
              <button onClick={onClose} className="btn-primary px-8 py-3">
                Fechar
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ─── Table Info Editor ────────────────────────────────────────────────────────
function TableInfoEditor({ tableInfo, onSave, onImportClick, catalogLoading }) {
  const [editing, setEditing] = useState(false)
  const [form, setForm] = useState(tableInfo)

  const submit = () => {
    onSave(form)
    setEditing(false)
  }

  if (!editing) {
    return (
      <div className="bg-weg-blue text-white rounded-xl px-5 py-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-white/60 text-xs uppercase tracking-wide mb-0.5">Tabela de Preços Ativa</p>
          <h2 className="text-lg font-bold">{tableInfo.nome}</h2>
          {tableInfo.observacao && (
            <p className="text-white/60 text-xs mt-0.5">{tableInfo.observacao}</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={onImportClick}
            disabled={catalogLoading}
            title={catalogLoading ? 'Aguarde o catálogo terminar de carregar do servidor' : undefined}
            className="flex items-center gap-1.5 bg-weg-orange hover:bg-weg-orange-dark border border-white/20 rounded-lg px-4 py-2 text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <ArrowUpFromLine size={15} /> {catalogLoading ? 'Carregando catálogo…' : 'Importar nova tabela'}
          </button>
          <button
            onClick={() => { setForm(tableInfo); setEditing(true) }}
            className="flex items-center gap-1.5 bg-white/10 hover:bg-white/20 border border-white/20 rounded-lg px-3 py-2 text-sm font-medium transition-colors"
          >
            <Edit3 size={14} /> Editar
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="bg-white border-2 border-weg-blue rounded-xl p-5">
      <h3 className="font-semibold text-gray-900 mb-4 flex items-center gap-2">
        <FileText size={16} className="text-weg-blue" /> Editar Informações da Tabela
      </h3>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2">
          <label className="block text-xs font-medium text-gray-600 mb-1">Nome da tabela</label>
          <input
            value={form.nome}
            onChange={e => setForm(f => ({ ...f, nome: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
            placeholder="Ex: Lista Dezembro 2025 R0"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Mês/Ano</label>
          <input
            type="month"
            value={form.mes}
            onChange={e => setForm(f => ({ ...f, mes: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Versão</label>
          <input
            value={form.versao}
            onChange={e => setForm(f => ({ ...f, versao: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
            placeholder="R0, R1..."
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Validade da proposta (dias)</label>
          <input
            type="number" min="1"
            value={form.validityDays ?? 7}
            onChange={e => setForm(f => ({ ...f, validityDays: Math.max(1, parseInt(e.target.value) || 7) }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
          />
          <p className="text-[11px] text-gray-400 mt-1">Após vencer, a cotação reprecifica pela lista vigente ao ser reaberta e salva — a não ser que o preço tenha sido travado manualmente.</p>
        </div>
        <div className="sm:col-span-2">
          <label className="block text-xs font-medium text-gray-600 mb-1">Observação</label>
          <input
            value={form.observacao}
            onChange={e => setForm(f => ({ ...f, observacao: e.target.value }))}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
            placeholder="Ex: Preços FOB Itajaí-SC..."
          />
        </div>
      </div>
      <div className="flex gap-2 mt-4">
        <button onClick={submit} className="btn-primary flex items-center gap-1.5 px-4 py-2 text-sm">
          <Save size={14} /> Salvar
        </button>
        <button onClick={() => setEditing(false)} className="btn-outline px-4 py-2 text-sm">
          Cancelar
        </button>
      </div>
    </div>
  )
}

// ─── Inline edit row ──────────────────────────────────────────────────────────
function ProductRow({ product, onUpdate, onDelete }) {
  const [editing, setEditing] = useState(false)
  const [form, setForm] = useState(product)
  const [confirmDelete, setConfirmDelete] = useState(false)

  const save = () => {
    onUpdate(product.id, {
      ...form,
      preco: form.preco === '' || form.preco === null ? null : parseFloat(form.preco),
      potencia: form.potencia === '' ? null : parseFloat(form.potencia),
    })
    setEditing(false)
  }

  const cancel = () => {
    setForm(product)
    setEditing(false)
  }

  if (editing) {
    return (
      <tr className="bg-blue-50 border-b border-blue-100">
        <td className="px-3 py-2" colSpan="7">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-2">
            <div>
              <label className="text-[10px] text-gray-500 uppercase">Nome</label>
              <input value={form.nome} onChange={e => setForm(f => ({ ...f, nome: e.target.value }))}
                className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="text-[10px] text-gray-500 uppercase">Código SAP</label>
              <input value={form.codigo} onChange={e => setForm(f => ({ ...f, codigo: e.target.value }))}
                className="w-full border border-blue-300 rounded px-2 py-1 text-xs font-mono focus:outline-none focus:ring-1 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="text-[10px] text-gray-500 uppercase">Modelo</label>
              <input value={form.modelo || ''} onChange={e => setForm(f => ({ ...f, modelo: e.target.value }))}
                className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="text-[10px] text-gray-500 uppercase">Categoria</label>
              <select value={form.categoria} onChange={e => setForm(f => ({ ...f, categoria: e.target.value }))}
                className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue">
                {ALL_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="text-[10px] text-gray-500 uppercase">Preço (R$)</label>
              <input type="number" step="0.01" value={form.preco ?? ''} onChange={e => setForm(f => ({ ...f, preco: e.target.value }))}
                placeholder="Sob consulta"
                className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="text-[10px] text-gray-500 uppercase">Potência</label>
              <input type="number" step="0.001" value={form.potencia ?? ''} onChange={e => setForm(f => ({ ...f, potencia: e.target.value }))}
                className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="text-[10px] text-gray-500 uppercase">Unid. Potência</label>
              <input value={form.unidadePotencia || ''} onChange={e => setForm(f => ({ ...f, unidadePotencia: e.target.value }))}
                placeholder="kW, Wp, cv..."
                className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="text-[10px] text-gray-500 uppercase">Estoque</label>
              <select value={form.estoque} onChange={e => setForm(f => ({ ...f, estoque: e.target.value }))}
                className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue">
                <option>Disponível</option>
                <option>Previsão</option>
                <option>Esgotado</option>
              </select>
            </div>
            {form.estoque === 'Previsão' && (
              <div>
                <label className="text-[10px] text-gray-500 uppercase">Data de Previsão</label>
                <input type="date" value={form.estoque_previsao || ''}
                  onChange={e => setForm(f => ({ ...f, estoque_previsao: e.target.value }))}
                  className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue" />
                <PrevisaoAviso value={form.estoque_previsao} compact />
              </div>
            )}
          </div>
          <div>
            <label className="text-[10px] text-gray-500 uppercase">Descrição</label>
            <textarea value={form.descricao || ''} onChange={e => setForm(f => ({ ...f, descricao: e.target.value }))}
              rows={2}
              className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue" />
          </div>
          <div>
            <label className="text-[10px] text-gray-500 uppercase">Datasheet (opcional, sobrepõe o link padrão da linha)</label>
            <input type="text" value={form.datasheetUrl || ''} onChange={e => setForm(f => ({ ...f, datasheetUrl: e.target.value }))}
              placeholder="https://..."
              className="w-full border border-blue-300 rounded px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-weg-blue" />
          </div>
          <div className="flex gap-2 mt-2">
            <button onClick={save} className="flex items-center gap-1 bg-green-600 hover:bg-green-700 text-white text-xs font-medium px-3 py-1.5 rounded-lg">
              <Check size={12} /> Salvar
            </button>
            <button onClick={cancel} className="flex items-center gap-1 bg-gray-200 hover:bg-gray-300 text-gray-700 text-xs font-medium px-3 py-1.5 rounded-lg">
              <X size={12} /> Cancelar
            </button>
          </div>
        </td>
      </tr>
    )
  }

  return (
    <tr className="border-b border-gray-100 hover:bg-gray-50 group transition-colors">
      <td className="px-3 py-2.5">
        <p className="text-sm font-medium text-gray-900 leading-tight">{product.nome}</p>
        <p className="text-xs text-gray-400 font-mono">{product.codigo}</p>
      </td>
      <td className="px-3 py-2.5 text-xs text-gray-600 max-w-[180px]">
        <span className="truncate block">{product.categoria}</span>
      </td>
      <td className="px-3 py-2.5">
        {product.potencia && (
          <span className="text-xs font-semibold text-weg-blue bg-blue-50 px-2 py-0.5 rounded">
            {product.potencia} {product.unidadePotencia}
          </span>
        )}
      </td>
      <td className="px-3 py-2.5 text-sm font-bold text-gray-800">
        {product.preco
          ? <>{product.preco.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}{product.unidadeVenda ? `/${product.unidadeVenda}` : ''}</>
          : <span className="text-gray-400 font-normal text-xs">Sob consulta</span>}
      </td>
      <td className="px-3 py-2.5">
        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
          product.estoque === 'Disponível' || !product.estoque ? 'bg-green-100 text-green-700' :
          product.estoque === 'Esgotado' || product.estoque === 'Sem estoque' ? 'bg-red-100 text-red-600' :
          'bg-yellow-100 text-yellow-700'
        }`}>
          {product.estoque === 'Sem estoque' ? 'Esgotado' : (product.estoque || 'Disponível')}
        </span>
        {product.estoque === 'Previsão' && product.estoque_previsao && (
          <p className="text-[10px] text-yellow-700 mt-0.5">
            {new Date(product.estoque_previsao + 'T12:00:00').toLocaleDateString('pt-BR')}
          </p>
        )}
      </td>
      <td className="px-3 py-2.5">
        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
          <button
            onClick={() => setEditing(true)}
            className="p-1.5 rounded-lg hover:bg-blue-100 text-blue-600 transition-colors"
            title="Editar"
          >
            <Edit3 size={14} />
          </button>
          {confirmDelete ? (
            <>
              <button onClick={() => onDelete(product.id)}
                className="p-1.5 rounded-lg bg-red-100 hover:bg-red-200 text-red-600 transition-colors" title="Confirmar exclusão">
                <Check size={14} />
              </button>
              <button onClick={() => setConfirmDelete(false)}
                className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500 transition-colors">
                <X size={14} />
              </button>
            </>
          ) : (
            <button onClick={() => setConfirmDelete(true)}
              className="p-1.5 rounded-lg hover:bg-red-100 text-red-500 transition-colors" title="Excluir">
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </td>
    </tr>
  )
}

// ─── Add Product Modal ────────────────────────────────────────────────────────
function AddProductModal({ onAdd, onClose }) {
  const [form, setForm] = useState({ ...EMPTY_PRODUCT })

  const submit = (e) => {
    e.preventDefault()
    if (!form.nome || !form.codigo) return
    onAdd({
      ...form,
      preco: form.preco === '' ? null : parseFloat(form.preco),
      potencia: form.potencia === '' ? null : parseFloat(form.potencia),
      specs: {},
    })
    onClose()
  }

  return (
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
        <div className="bg-weg-blue text-white px-6 py-4 rounded-t-2xl flex items-center justify-between">
          <h3 className="font-bold flex items-center gap-2"><Plus size={18} /> Novo Produto</h3>
          <button onClick={onClose} className="p-1.5 rounded-full hover:bg-white/20"><X size={18} /></button>
        </div>
        <form onSubmit={submit} className="p-6 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-gray-700 mb-1">Nome do produto *</label>
              <input required value={form.nome} onChange={e => setForm(f => ({ ...f, nome: e.target.value }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Código SAP *</label>
              <input required value={form.codigo} onChange={e => setForm(f => ({ ...f, codigo: e.target.value }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Modelo</label>
              <input value={form.modelo} onChange={e => setForm(f => ({ ...f, modelo: e.target.value }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Categoria</label>
              <select value={form.categoria} onChange={e => setForm(f => ({ ...f, categoria: e.target.value }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue">
                {ALL_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Tipo / Descrição curta</label>
              <input value={form.tipo} onChange={e => setForm(f => ({ ...f, tipo: e.target.value }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Fabricante</label>
              <input value={form.fabricante} onChange={e => setForm(f => ({ ...f, fabricante: e.target.value }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Preço unitário (R$)</label>
              <input type="number" step="0.01" placeholder="Deixar vazio = Sob consulta"
                value={form.preco} onChange={e => setForm(f => ({ ...f, preco: e.target.value }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
            <div className="flex gap-2">
              <div className="flex-1">
                <label className="block text-xs font-semibold text-gray-700 mb-1">Potência</label>
                <input type="number" step="0.001" value={form.potencia} onChange={e => setForm(f => ({ ...f, potencia: e.target.value }))}
                  className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
              </div>
              <div className="w-20">
                <label className="block text-xs font-semibold text-gray-700 mb-1">Unid.</label>
                <input value={form.unidadePotencia} onChange={e => setForm(f => ({ ...f, unidadePotencia: e.target.value }))}
                  placeholder="kW"
                  className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-700 mb-1">Estoque</label>
              <select value={form.estoque} onChange={e => setForm(f => ({ ...f, estoque: e.target.value }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue">
                <option>Disponível</option>
                <option>Previsão</option>
                <option>Esgotado</option>
              </select>
              {form.estoque === 'Previsão' && (
                <div className="mt-2">
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Data de Previsão</label>
                  <input type="date" value={form.estoque_previsao || ''}
                    onChange={e => setForm(f => ({ ...f, estoque_previsao: e.target.value }))}
                    className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
                  <PrevisaoAviso value={form.estoque_previsao} />
                </div>
              )}
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-gray-700 mb-1">Descrição</label>
              <textarea value={form.descricao} onChange={e => setForm(f => ({ ...f, descricao: e.target.value }))}
                rows={3}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-semibold text-gray-700 mb-1">Datasheet (opcional, sobrepõe o link padrão da linha)</label>
              <input type="text" value={form.datasheetUrl || ''} onChange={e => setForm(f => ({ ...f, datasheetUrl: e.target.value }))}
                placeholder="https://..."
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
          </div>
          <div className="flex gap-3 pt-2 border-t border-gray-100">
            <button type="submit" className="btn-primary flex items-center gap-2 px-5 py-2.5">
              <Plus size={15} /> Adicionar produto
            </button>
            <button type="button" onClick={onClose} className="btn-outline px-5 py-2.5">
              Cancelar
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── Disponibilidade de Materiais ────────────────────────────────────────────
const DISP_STATUS = {
  'Disponível': { dot: 'bg-green-500', badge: 'bg-green-100 text-green-700 border-green-300', pdfBg: '#f0fdf4', pdfColor: '#16a34a' },
  'Previsão':   { dot: 'bg-yellow-400', badge: 'bg-yellow-100 text-yellow-700 border-yellow-300', pdfBg: '#fefce8', pdfColor: '#d97706' },
  'Esgotado':   { dot: 'bg-red-500',   badge: 'bg-red-100 text-red-600 border-red-300',     pdfBg: '#fef2f2', pdfColor: '#dc2626' },
}
const DISP_KEYS = ['Disponível', 'Previsão', 'Esgotado']

// Lê PDF e agrupa itens de texto por linha (usando posição Y)
async function extractPdfLines(file) {
  const pdfjsLib = await import('pdfjs-dist')
  // ?url: o Vite resolve o arquivo do worker (dev e build). O new URL com
  // nome de pacote resolvia pra /src/pages/pdfjs-dist/... (404) e todo
  // PDF dava erro antes de ser lido.
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  const buffer = await file.arrayBuffer()
  const pdf    = await pdfjsLib.getDocument({ data: buffer }).promise
  const allLines = []

  for (let p = 1; p <= pdf.numPages; p++) {
    const page    = await pdf.getPage(p)
    const content = await page.getTextContent()

    // Agrupa itens pelo Y arredondado (tolerância 3pt = mesma linha)
    const byY = {}
    content.items.forEach(it => {
      if (!it.str?.trim()) return
      const y = Math.round(it.transform[5] / 3) * 3
      ;(byY[y] = byY[y] || []).push({ x: it.transform[4], str: it.str })
    })

    Object.entries(byY)
      .sort(([a], [b]) => Number(b) - Number(a)) // Y decrescente = topo → base
      .forEach(([, items]) => {
        const line = items.sort((a, b) => a.x - b.x).map(i => i.str).join(' ').trim()
        if (line) allLines.push(line)
      })
  }
  return allLines
}

// Data de previsão que só grava ao sair do campo (blur) ou Enter. Gravar a
// cada onChange disparava várias gravações+publicações seguidas do catálogo
// enquanto a data era digitada (dia, mês, ano).
function DataPrevisaoInput({ value, onSave, className }) {
  const [v, setV] = useState(value || '')
  useEffect(() => { setV(value || '') }, [value])
  const salvar = () => { if ((v || '') !== (value || '')) onSave(v) }
  return (
    <input
      type="date"
      value={v}
      onChange={e => setV(e.target.value)}
      onBlur={salvar}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
      className={className}
    />
  )
}

// Aviso embaixo dos campos de data de previsão: data que já passou (o
// material chegou? corrija a data) ou previsão chegando (revise).
function PrevisaoAviso({ value, compact = false }) {
  const dias = diasAtePrevisao(value)
  if (dias === null || dias > 7) return null
  const vencida = dias < 0
  return (
    <p className={`${compact ? 'text-[10px]' : 'text-xs'} mt-1 flex items-start gap-1 font-semibold ${vencida ? 'text-red-600' : 'text-amber-600'}`}>
      <AlertTriangle size={compact ? 10 : 12} className="shrink-0 mt-px" />
      {vencida ? 'Essa data já passou — confirme se o material chegou ou corrija a previsão.' : textoAlertaPrevisao(dias)}
    </p>
  )
}

function DisponibilidadeCard() {
  const { products, updateProduct, updateProducts } = useProducts()
  const [open, setOpen]           = useState(false)
  const [catFilter, setCatFilter] = useState('Todos')
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState(null) // { matched, updates }
  const [importError, setImportError]   = useState(null)
  const importRef = useRef(null)

  const cats     = useMemo(() => ['Todos', ...Array.from(new Set(products.map(p => p.categoria).filter(Boolean)))], [products])
  const filtered = useMemo(() => products.filter(p => catFilter === 'Todos' || p.categoria === catFilter), [products, catFilter])

  const counts = useMemo(() =>
    DISP_KEYS.reduce((acc, k) => ({ ...acc, [k]: products.filter(p => (p.estoque || 'Disponível') === k).length }), {})
  , [products])
  const paraRevisar = useMemo(() => produtosParaRevisar(products), [products])

  const handlePdfImport = async (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ''
    setImporting(true)
    setImportResult(null)
    setImportError(null)
    try {
      const lines     = await extractPdfLines(file)
      const knownSAPs = products.map(p => p.codigo).filter(c => /^\d{8}$/.test(c))
      const updates   = parseStockPdfLines(lines, knownSAPs)
      const matched   = Object.entries(updates).map(([sap, { status, previsao }]) => {
        const product = products.find(p => p.codigo === sap)
        const mudouStatus = product && (product.estoque || 'Disponível') !== status
        const mudouData   = product && status === 'Previsão' && previsao && previsao !== (product.estoque_previsao || '')
        return { sap, status, previsao, product, changed: !!(mudouStatus || mudouData) }
      }).filter(r => r.product)
      // Códigos do informativo que não existem no catálogo (ficam de fora)
      const sapsDoPdf = [...new Set(lines.map(l => (l.match(/^\s*(\d{8})\b/) || [])[1]).filter(Boolean))]
      const naoNoCatalogo = sapsDoPdf.filter(s => !knownSAPs.includes(s))
      setImportResult({ updates, matched, naoNoCatalogo, fileName: file.name, total: Object.keys(updates).length })
    } catch (err) {
      setImportError('Erro ao ler o PDF: ' + (err.message || 'verifique se o arquivo é um PDF com texto selecionável.'))
    }
    setImporting(false)
  }

  const applyImport = () => {
    if (!importResult) return
    // Uma gravação só (updateProduct num loop salvava só o último produto)
    updateProducts(Object.fromEntries(importResult.matched.filter(r => r.changed).map(r => [r.product.id, {
      estoque: r.status,
      estoque_previsao: r.status === 'Previsão' ? (r.previsao || r.product.estoque_previsao || '') : '',
    }])))
    setImportResult(null)
  }

  const exportPDF = () => {
    const esc = v => String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    const rows = filtered.map(p => {
      const st  = p.estoque || 'Disponível'
      const cfg = DISP_STATUS[st] || DISP_STATUS['Disponível']
      return `<tr>
        <td>${esc(p.nome)}</td>
        <td style="font-family:monospace">${esc(p.codigo)}</td>
        <td>${esc(p.categoria)}</td>
        <td style="text-align:center;background:${cfg.pdfBg};color:${cfg.pdfColor};font-weight:700">${esc(st)}</td>
      </tr>`
    }).join('')
    const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Disponibilidade de Materiais</title>
<style>
  body{font-family:Arial,sans-serif;font-size:11px;margin:24px}
  h2{color:#003087;margin:0 0 4px}
  .sub{color:#666;font-size:10px;margin-bottom:12px}
  .legend{display:flex;gap:20px;margin-bottom:14px;font-size:11px}
  .dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:5px;vertical-align:middle}
  table{width:100%;border-collapse:collapse}
  th{background:#003087;color:#fff;padding:6px 10px;border:1px solid #ccc;text-align:left;font-size:10px}
  td{padding:5px 10px;border:1px solid #ddd}
  tr:nth-child(even) td{background:#f8f9fa}
  @media print{body{margin:10px}}
</style></head><body>
<h2>Disponibilidade de Materiais</h2>
<p class="sub">Gerado em ${new Date().toLocaleDateString('pt-BR', {day:'2-digit',month:'long',year:'numeric'})} · ${filtered.length} item${filtered.length!==1?'s':''}</p>
<div class="legend">
  <span><span class="dot" style="background:#16a34a"></span>Disponível (${counts['Disponível']})</span>
  <span><span class="dot" style="background:#d97706"></span>Previsão (${counts['Previsão']})</span>
  <span><span class="dot" style="background:#dc2626"></span>Esgotado (${counts['Esgotado']})</span>
</div>
<table>
  <thead><tr><th>Produto</th><th>SAP</th><th>Categoria</th><th style="width:100px;text-align:center">Disponibilidade</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
</body></html>`
    const win = window.open('', '_blank', 'width=900,height=700')
    if (!win) return
    win.document.write(html)
    win.document.close()
    win.focus()
    setTimeout(() => win.print(), 600)
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 mb-5 overflow-hidden">
      {/* input oculto para PDF */}
      <input ref={importRef} type="file" accept=".pdf" className="hidden" onChange={handlePdfImport} />

      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4">
        <button
          onClick={() => setOpen(v => !v)}
          className="flex items-center gap-3 flex-1 text-left hover:opacity-80 transition-opacity"
        >
          <div className="flex gap-1.5 shrink-0">
            <span className="w-3 h-3 rounded-full bg-green-500" />
            <span className="w-3 h-3 rounded-full bg-yellow-400" />
            <span className="w-3 h-3 rounded-full bg-red-500" />
          </div>
          <div>
            <p className="font-semibold text-gray-900 text-sm">Disponibilidade de Materiais</p>
            <p className="text-xs text-gray-400 mt-0.5">
              <span className="text-green-600 font-semibold">{counts['Disponível']}</span> disponível ·{' '}
              <span className="text-yellow-600 font-semibold">{counts['Previsão']}</span> previsão ·{' '}
              <span className="text-red-500 font-semibold">{counts['Esgotado']}</span> esgotado
            </p>
          </div>
        </button>
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => importRef.current?.click()}
            disabled={importing}
            className="flex items-center gap-1.5 text-xs px-3 py-1.5 bg-weg-blue hover:bg-weg-blue/90 text-white font-semibold rounded-lg transition-colors disabled:opacity-60"
          >
            {importing
              ? <><div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" /> Lendo PDF…</>
              : <><ArrowUpFromLine size={13} /> Importar PDF</>}
          </button>
          <button onClick={() => setOpen(v => !v)} className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100">
            <ChevronDown size={16} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        </div>
      </div>

      {/* Previsões vencidas / chegando — admin confirma se chegou ou ajusta a data */}
      {paraRevisar.length > 0 && (
        <div className="mx-5 mb-3 border border-amber-300 bg-amber-50 rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 flex items-center gap-2 border-b border-amber-200">
            <AlertTriangle size={14} className="text-amber-600 shrink-0" />
            <p className="text-xs font-semibold text-amber-900">
              {paraRevisar.length} previs{paraRevisar.length === 1 ? 'ão' : 'ões'} de estoque pra revisar — o material chegou?
            </p>
          </div>
          <div className="divide-y divide-amber-100 max-h-56 overflow-y-auto">
            {paraRevisar.map(({ product: p, dias }) => (
              <div key={p.id} className="px-4 py-2 flex items-center gap-3 flex-wrap text-xs">
                <div className="flex-1 min-w-[160px]">
                  <p className="font-semibold text-gray-800 truncate" title={p.nome}>{p.nome}</p>
                  <p className={dias < 0 ? 'text-red-600 font-semibold' : 'text-amber-700'}>
                    {p.estoque_previsao.split('-').reverse().join('/')} · {textoAlertaPrevisao(dias)}
                  </p>
                </div>
                <button
                  onClick={() => updateProduct(p.id, { estoque: 'Disponível', estoque_previsao: '' })}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-green-600 hover:bg-green-700 text-white font-semibold"
                >
                  <Check size={12} /> Chegou
                </button>
                <label className="flex items-center gap-1 text-gray-600">
                  Nova data
                  <DataPrevisaoInput
                    value={p.estoque_previsao}
                    onSave={v => updateProduct(p.id, { estoque_previsao: v })}
                    className="border border-amber-300 rounded px-1.5 py-0.5 bg-white focus:outline-none focus:ring-1 focus:ring-amber-400"
                  />
                </label>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Import error */}
      {importError && (
        <div className="mx-5 mb-3 bg-red-50 border border-red-200 rounded-xl p-3 flex items-start gap-2 text-xs text-red-700">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold mb-0.5">Falha na leitura do PDF</p>
            <p>{importError}</p>
            <p className="text-red-500 mt-1">Certifique-se de que o PDF tem texto selecionável (não é imagem escaneada) e contém códigos SAP de 8 dígitos.</p>
          </div>
          <button onClick={() => setImportError(null)} className="ml-auto shrink-0 hover:text-red-900"><X size={14} /></button>
        </div>
      )}

      {/* Import result preview */}
      {importResult && (
        <div className="mx-5 mb-3 border border-weg-blue/30 rounded-xl overflow-hidden">
          <div className="bg-weg-blue/5 px-4 py-3 flex items-center justify-between gap-3 border-b border-weg-blue/20">
            <div>
              <p className="font-semibold text-gray-900 text-sm flex items-center gap-1.5">
                <CheckCircle2 size={14} className="text-weg-blue" />
                PDF lido: <span className="font-mono text-xs text-gray-500 ml-1">{importResult.fileName}</span>
              </p>
              <p className="text-xs text-gray-500 mt-0.5">
                {importResult.matched.length} produto{importResult.matched.length !== 1 ? 's' : ''} encontrado{importResult.matched.length !== 1 ? 's' : ''} ·{' '}
                <strong className="text-weg-blue">{importResult.matched.filter(r => r.changed).length}</strong> com status diferente
                {importResult.naoNoCatalogo?.length > 0 && (
                  <span className="block text-gray-400" title={importResult.naoNoCatalogo.join(', ')}>
                    {importResult.naoNoCatalogo.length} código{importResult.naoNoCatalogo.length !== 1 ? 's' : ''} do PDF não {importResult.naoNoCatalogo.length !== 1 ? 'estão' : 'está'} no catálogo (ignorado{importResult.naoNoCatalogo.length !== 1 ? 's' : ''})
                  </span>
                )}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                onClick={applyImport}
                disabled={importResult.matched.filter(r => r.changed).length === 0}
                className="flex items-center gap-1.5 text-xs px-3 py-1.5 bg-green-600 hover:bg-green-700 text-white font-semibold rounded-lg disabled:opacity-40"
              >
                <Check size={13} /> Aplicar {importResult.matched.filter(r => r.changed).length} alteraç{importResult.matched.filter(r => r.changed).length !== 1 ? 'ões' : 'ão'}
              </button>
              <button onClick={() => setImportResult(null)} className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100">
                <X size={14} />
              </button>
            </div>
          </div>
          <div className="max-h-48 overflow-y-auto overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-gray-50 border-b border-gray-200">
                <tr>
                  <th className="px-3 py-2 text-left font-semibold text-gray-500">Produto</th>
                  <th className="px-3 py-2 text-left font-semibold text-gray-500 hidden md:table-cell">SAP</th>
                  <th className="px-3 py-2 text-center font-semibold text-gray-500">Atual</th>
                  <th className="px-3 py-2 text-center font-semibold text-gray-500">PDF</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {importResult.matched.map(r => {
                  const atual = r.product.estoque || 'Disponível'
                  const cfgA  = DISP_STATUS[atual]  || DISP_STATUS['Disponível']
                  const cfgN  = DISP_STATUS[r.status] || DISP_STATUS['Disponível']
                  return (
                    <tr key={r.sap} className={r.changed ? 'bg-blue-50/40' : ''}>
                      <td className="px-3 py-2 text-gray-800 truncate max-w-[180px]">{r.product.nome}</td>
                      <td className="px-3 py-2 font-mono text-gray-400 hidden md:table-cell">{r.sap}</td>
                      <td className="px-3 py-2 text-center">
                        <span className={`px-2 py-0.5 rounded-full border font-semibold text-[10px] ${cfgA.badge}`}>{atual}</span>
                      </td>
                      <td className="px-3 py-2 text-center">
                        <span className={`px-2 py-0.5 rounded-full border font-semibold text-[10px] ${cfgN.badge} ${r.changed ? 'ring-1 ring-weg-blue' : 'opacity-50'}`}>{r.status}</span>
                        {r.previsao && (
                          <span className="block text-[10px] text-yellow-700 mt-0.5">{r.previsao.split('-').reverse().join('/')}</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
                {importResult.matched.length === 0 && (
                  <tr><td colSpan={4} className="px-4 py-6 text-center text-gray-400">
                    Nenhum código SAP de 8 dígitos reconhecido no PDF.<br />
                    <span className="text-xs">Verifique se o PDF contém os códigos SAP dos produtos.</span>
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {open && (
        <div className="border-t border-gray-100">
          {/* Legend + filters + PDF */}
          <div className="px-5 py-3 bg-gray-50 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-5 text-xs font-medium">
              {DISP_KEYS.map(k => (
                <span key={k} className="flex items-center gap-1.5">
                  <span className={`w-2.5 h-2.5 rounded-full ${DISP_STATUS[k].dot}`} />
                  {k}
                </span>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <select
                value={catFilter}
                onChange={e => setCatFilter(e.target.value)}
                className="border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs text-gray-700 focus:outline-none focus:ring-1 focus:ring-weg-blue bg-white"
              >
                {cats.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <button
                onClick={exportPDF}
                className="flex items-center gap-1.5 text-xs px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-lg transition-colors"
              >
                <Printer size={13} /> Lista em PDF
              </button>
            </div>
          </div>

          {/* Table */}
          <div className="max-h-[420px] overflow-y-auto overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-gray-50 border-b border-gray-200 z-10">
                <tr>
                  <th className="px-4 py-2.5 text-left font-semibold text-gray-500 uppercase tracking-wide">Produto</th>
                  <th className="px-3 py-2.5 text-left font-semibold text-gray-500 uppercase tracking-wide hidden md:table-cell">SAP</th>
                  <th className="px-3 py-2.5 text-left font-semibold text-gray-500 uppercase tracking-wide hidden lg:table-cell">Categoria</th>
                  <th className="px-4 py-2.5 text-center font-semibold text-gray-500 uppercase tracking-wide">Disponibilidade</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {filtered.map(p => {
                  const st  = p.estoque || 'Disponível'
                  return (
                    <tr key={p.id} className="hover:bg-gray-50/60 transition-colors">
                      <td className="px-4 py-2 text-gray-800 font-medium">
                        <p className="truncate max-w-[220px]" title={p.nome}>{p.nome}</p>
                      </td>
                      <td className="px-3 py-2 font-mono text-gray-400 hidden md:table-cell">{p.codigo}</td>
                      <td className="px-3 py-2 text-gray-500 hidden lg:table-cell truncate max-w-[120px]">{p.categoria}</td>
                      <td className="px-4 py-2">
                        <div className="flex flex-col items-center gap-1.5">
                          <div className="flex items-center justify-center gap-1">
                            {DISP_KEYS.map(key => (
                              <button
                                key={key}
                                onClick={() => updateProduct(p.id, { estoque: key, ...(key !== 'Previsão' ? { estoque_previsao: '' } : {}) })}
                                className={`px-2 py-0.5 rounded-full border font-semibold text-[10px] transition-all ${
                                  st === key
                                    ? DISP_STATUS[key].badge
                                    : 'bg-white text-gray-300 border-gray-200 hover:border-gray-400 hover:text-gray-500'
                                }`}
                              >
                                {key}
                              </button>
                            ))}
                          </div>
                          {st === 'Previsão' && (
                            <DataPrevisaoInput
                              value={p.estoque_previsao}
                              onSave={v => updateProduct(p.id, { estoque_previsao: v })}
                              className="text-[10px] border border-yellow-300 rounded px-1.5 py-0.5 text-yellow-800 bg-yellow-50 focus:outline-none focus:ring-1 focus:ring-yellow-400 w-32"
                            />
                          )}
                          {st === 'Previsão' && (
                            <PrevisaoAviso value={p.estoque_previsao} compact />
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Desconto Card ───────────────────────────────────────────────────────────
function DescontoCard() {
  const { desconto, saveDesconto } = useProducts()
  const [local, setLocal] = useState(String(desconto))

  const commit = () => {
    const v = Math.min(100, Math.max(0, parseFloat(local.replace(',', '.')) || 0))
    setLocal(String(v))
    saveDesconto(v)
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-5 mb-4">
      <div className="flex items-start justify-between gap-6 flex-wrap">
        <div>
          <p className="font-semibold text-gray-900 text-sm mb-0.5">Desconto Comercial</p>
          <p className="text-xs text-gray-400">Aplicado sobre o subtotal em todos os orçamentos de kit</p>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <input
              type="number"
              min="0"
              max="100"
              step="0.5"
              value={local}
              onChange={e => setLocal(e.target.value)}
              onBlur={commit}
              onKeyDown={e => e.key === 'Enter' && commit()}
              className="w-24 border border-gray-200 rounded-lg px-3 py-2 text-sm text-center font-semibold focus:outline-none focus:border-weg-blue"
            />
            <span className="text-gray-600 font-semibold text-sm">%</span>
          </div>
          {desconto > 0 ? (
            <span className="inline-flex items-center gap-1 bg-green-100 text-green-700 text-xs font-semibold px-3 py-1.5 rounded-full">
              Desconto ativo: {desconto}%
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 bg-gray-100 text-gray-400 text-xs px-3 py-1.5 rounded-full">
              Sem desconto
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

// ─── Condições Comerciais Card ────────────────────────────────────────────────
function CondicoesCard() {
  const { condicoes, saveCondicoes } = useProducts()
  const [local, setLocal] = useState(condicoes)
  const [saved, setSaved] = useState(false)

  const commit = () => {
    saveCondicoes(local)
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-5 mb-4">
      <div className="mb-3">
        <p className="font-semibold text-gray-900 text-sm mb-0.5">Condições Comerciais</p>
        <p className="text-xs text-gray-400">
          Aparece no rodapé de impressão de todos os kits (novos e já salvos) para todos os usuários.
        </p>
      </div>
      <textarea
        rows={4}
        value={local}
        onChange={e => setLocal(e.target.value)}
        className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-700 focus:outline-none focus:border-weg-blue resize-y"
        placeholder="Ex: Preços FOB Itajaí-SC. Validade 7 dias..."
      />
      <div className="flex items-center justify-between mt-2">
        <button
          onClick={() => setLocal(condicoes)}
          className="text-xs text-gray-400 hover:text-gray-600"
        >
          Descartar alterações
        </button>
        <button
          onClick={commit}
          className={`px-4 py-1.5 rounded-lg text-sm font-semibold transition-colors ${
            saved ? 'bg-green-500 text-white' : 'bg-weg-blue hover:bg-weg-blue-mid text-white'
          }`}
        >
          {saved ? '✓ Salvo' : 'Salvar'}
        </button>
      </div>
    </div>
  )
}

// ─── Frete Section ───────────────────────────────────────────────────────────
function FreteSection() {
  const { freteOpcoes, addFreteOpcao, updateFreteOpcao, deleteFreteOpcao, resetFrete } = useProducts()
  const [open, setOpen]       = useState(false)
  const [editId, setEditId]   = useState(null)
  const [editNome, setEditNome]     = useState('')
  const [editAcrescimo, setEditAcrescimo] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [newNome, setNewNome]       = useState('')
  const [newAcrescimo, setNewAcrescimo]   = useState('')

  const startEdit = (f) => {
    setEditId(f.id)
    setEditNome(f.nome)
    setEditAcrescimo(String(f.acrescimo))
  }
  const saveEdit = () => {
    const ac = parseFloat(editAcrescimo.replace(',', '.'))
    if (!editNome.trim() || isNaN(ac)) return
    updateFreteOpcao(editId, { nome: editNome.trim(), acrescimo: ac })
    setEditId(null)
  }
  const saveNew = () => {
    const ac = parseFloat(newAcrescimo.replace(',', '.'))
    if (!newNome.trim() || isNaN(ac)) return
    addFreteOpcao({ nome: newNome.trim(), acrescimo: ac })
    setNewNome(''); setNewAcrescimo(''); setShowNew(false)
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden mb-6">
      {/* Header row — always visible */}
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-5 py-4 text-left hover:bg-gray-50 transition-colors"
      >
        <div className="flex items-center gap-3">
          <Truck size={18} className="text-weg-blue" />
          <div>
            <p className="font-semibold text-gray-900 text-sm">Tabela de Frete / Modalidade de Entrega</p>
            <p className="text-xs text-gray-400">{freteOpcoes.length} modalidades configuradas</p>
          </div>
        </div>
        <ChevronDown size={16} className={`text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="border-t border-gray-100">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200">
                  <th className="px-4 py-2.5 text-left text-xs font-semibold text-gray-500 uppercase">Modalidade de Frete</th>
                  <th className="px-4 py-2.5 text-center text-xs font-semibold text-gray-500 uppercase w-28">Acréscimo</th>
                  <th className="px-4 py-2.5 text-center text-xs font-semibold text-gray-500 uppercase w-24">% sobre total</th>
                  <th className="px-4 py-2.5 w-20"></th>
                </tr>
              </thead>
              <tbody>
                {freteOpcoes.map(f => (
                  <tr key={f.id} className="border-b border-gray-100 hover:bg-gray-50">
                    {editId === f.id ? (
                      <>
                        <td className="px-4 py-2">
                          <input
                            value={editNome}
                            onChange={e => setEditNome(e.target.value)}
                            className="w-full border border-weg-blue rounded px-2 py-1 text-sm"
                            autoFocus
                          />
                        </td>
                        <td className="px-4 py-2">
                          <input
                            value={editAcrescimo}
                            onChange={e => setEditAcrescimo(e.target.value)}
                            className="w-full border border-weg-blue rounded px-2 py-1 text-sm text-center"
                            placeholder="ex: 1.055"
                          />
                        </td>
                        <td className="px-4 py-2 text-center text-xs text-gray-400">
                          {(() => { const a = parseFloat(editAcrescimo.replace(',','.')); return isNaN(a) ? '—' : `+${((a-1)*100).toFixed(1)}%` })()}
                        </td>
                        <td className="px-4 py-2">
                          <div className="flex gap-1 justify-end">
                            <button onClick={saveEdit} className="p-1.5 rounded text-green-600 hover:bg-green-50"><Check size={14}/></button>
                            <button onClick={() => setEditId(null)} className="p-1.5 rounded text-gray-400 hover:bg-gray-100"><X size={14}/></button>
                          </div>
                        </td>
                      </>
                    ) : (
                      <>
                        <td className="px-4 py-2.5 text-sm text-gray-800">{f.nome}</td>
                        <td className="px-4 py-2.5 text-center">
                          <span className="font-mono text-sm font-semibold text-weg-blue">{f.acrescimo.toFixed(3)}</span>
                        </td>
                        <td className="px-4 py-2.5 text-center text-xs text-gray-500">
                          {f.acrescimo === 1 ? 'Sem frete' : `+${((f.acrescimo - 1) * 100).toFixed(1)}%`}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="flex gap-1 justify-end">
                            <button onClick={() => startEdit(f)} className="p-1.5 rounded text-gray-400 hover:text-weg-blue hover:bg-blue-50"><Edit3 size={13}/></button>
                            <button onClick={() => deleteFreteOpcao(f.id)} className="p-1.5 rounded text-gray-400 hover:text-red-500 hover:bg-red-50"><Trash2 size={13}/></button>
                          </div>
                        </td>
                      </>
                    )}
                  </tr>
                ))}

                {/* New row */}
                {showNew && (
                  <tr className="border-b border-blue-100 bg-blue-50">
                    <td className="px-4 py-2">
                      <input
                        value={newNome}
                        onChange={e => setNewNome(e.target.value)}
                        className="w-full border border-weg-blue rounded px-2 py-1 text-sm"
                        placeholder="Ex: CIF – Sem descarga – Região..."
                        autoFocus
                      />
                    </td>
                    <td className="px-4 py-2">
                      <input
                        value={newAcrescimo}
                        onChange={e => setNewAcrescimo(e.target.value)}
                        className="w-full border border-weg-blue rounded px-2 py-1 text-sm text-center"
                        placeholder="1.055"
                      />
                    </td>
                    <td className="px-4 py-2 text-center text-xs text-gray-400">
                      {(() => { const a = parseFloat(newAcrescimo.replace(',','.')); return isNaN(a) ? '—' : `+${((a-1)*100).toFixed(1)}%` })()}
                    </td>
                    <td className="px-4 py-2">
                      <div className="flex gap-1 justify-end">
                        <button onClick={saveNew} className="p-1.5 rounded text-green-600 hover:bg-green-50"><Check size={14}/></button>
                        <button onClick={() => setShowNew(false)} className="p-1.5 rounded text-gray-400 hover:bg-gray-100"><X size={14}/></button>
                      </div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="px-4 py-3 flex items-center justify-between border-t border-gray-100 bg-gray-50">
            <button
              onClick={() => setShowNew(true)}
              className="flex items-center gap-1.5 text-sm text-weg-blue font-medium hover:bg-blue-50 px-3 py-1.5 rounded-lg"
            >
              <Plus size={14}/> Adicionar modalidade
            </button>
            <button
              onClick={() => { if (window.confirm('Restaurar tabela de frete padrão?')) resetFrete() }}
              className="text-xs text-gray-400 hover:text-orange-500 px-2 py-1 rounded"
            >
              Restaurar padrão
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── User Management ──────────────────────────────────────────────────────────
function UserManagement() {
  const { desconto } = useProducts()
  const [users, setUsers]     = useState([])
  const [emails, setEmails]   = useState({}) // id → email
  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState(null)
  const [acting, setActing]   = useState({}) // id → 'ativo'|'recusado'|null
  const [discMsg, setDiscMsg] = useState('')
  const [actionError, setActionError] = useState('')
  const flashActionError = (msg) => { setActionError(msg); setTimeout(() => setActionError(''), 6000) }

  const fetchUsers = async (silent = false) => {
    if (!silent) setLoading(true)
    setError(null)
    const profilesRes = await supabase.from('profiles').select('*').order('created_at', { ascending: false })
    if (profilesRes.error) { setError(profilesRes.error.message); if (!silent) setLoading(false); return }
    setUsers(profilesRes.data || [])
    const map = {}
    ;(profilesRes.data || []).forEach(p => { if (p.email) map[p.id] = p.email })
    setEmails(map)
    if (!silent) setLoading(false)
  }

  useEffect(() => { fetchUsers() }, [])

  // Auto-refresh a cada 30s para detectar novas solicitações
  useEffect(() => {
    const id = setInterval(() => fetchUsers(true), 30000)
    return () => clearInterval(id)
  }, [])

  // Checa sempre `error` explicitamente (supabase-js não lança exceção em
  // erro de banco/RLS, só resolve a promise com { error }) — senão a tela
  // mostra o status/papel novo mesmo quando a gravação falhou de verdade.
  const setStatus = async (id, status) => {
    setActing(a => ({ ...a, [id]: status }))
    const { error } = await supabase.from('profiles').update({ status }).eq('id', id)
    setActing(a => ({ ...a, [id]: null }))
    if (error) {
      console.error('[setStatus]', error)
      flashActionError(`Erro ao atualizar status: ${error.message || 'tente novamente.'}`)
      return
    }
    setUsers(u => u.map(p => p.id === id ? { ...p, status } : p))
    if (status === 'ativo') {
      try { notifyClienteApproved({ userId: id }) } catch (_) {}
    }
  }

  const setRole = async (id, role) => {
    const { error } = await supabase.from('profiles').update({ role }).eq('id', id)
    if (error) {
      console.error('[setRole]', error)
      flashActionError(`Erro ao alterar papel do usuário: ${error.message || 'tente novamente.'}`)
      return
    }
    setUsers(u => u.map(p => p.id === id ? { ...p, role } : p))
  }

  const setUserDesconto = async (id, value) => {
    const val = value === '' ? null : Math.max(0, Math.min(100, parseFloat(value)))
    const { error } = await supabase.from('profiles').update({ desconto_comercial: val }).eq('id', id)
    if (error) {
      console.error('[setUserDesconto]', error)
      flashActionError(`Erro ao alterar desconto: ${error.message || 'tente novamente.'}`)
      return
    }
    setUsers(u => u.map(p => p.id === id ? { ...p, desconto_comercial: val } : p))
    const nome = users.find(p => p.id === id)?.nome || emails[id] || 'cliente'
    setDiscMsg(`Desconto para ${nome} alterado.`)
    setTimeout(() => setDiscMsg(''), 4000)
  }

  const pending   = users.filter(u => u.status === 'pendente')
  const ativos    = users.filter(u => u.status === 'ativo')
  const recusados = users.filter(u => u.status === 'recusado')

  // Group users by CNPJ digits (normalized) for equipes view
  const teams = useMemo(() => {
    const map = {}
    users.filter(u => u.cnpj).forEach(u => {
      const key = u.cnpj.replace(/\D/g, '')
      if (!map[key]) map[key] = { cnpj: u.cnpj, empresa: u.empresa || '', members: [] }
      map[key].members.push(u)
    })
    return Object.values(map).sort((a, b) => a.empresa.localeCompare(b.empresa))
  }, [users])

  const fmtDate = d => d ? new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
  const initials = nome => (nome || '?').split(' ').slice(0, 2).map(n => n[0]).join('').toUpperCase()

  // ── Card for pending request ──
  const PendingCard = ({ user }) => {
    const isBusy = acting[user.id]
    return (
      <div className="bg-white rounded-2xl border-2 border-yellow-200 shadow-sm p-5 space-y-4">
        {/* Top: avatar + name */}
        <div className="flex items-start gap-3">
          <div className="w-12 h-12 rounded-full bg-weg-blue flex items-center justify-center text-white font-bold text-sm shrink-0">
            {initials(user.nome)}
          </div>
          <div className="flex-1 min-w-0">
            <p className="font-bold text-gray-900 text-base leading-tight">{user.nome || '—'}</p>
            {user.empresa && (
              <p className="text-sm text-gray-500 flex items-center gap-1 mt-0.5">
                <Building2 size={12} className="text-gray-400" /> {user.empresa}
              </p>
            )}
          </div>
          <span className="text-xs bg-yellow-100 text-yellow-700 font-semibold px-2.5 py-1 rounded-full flex items-center gap-1 shrink-0">
            <Clock size={11} /> Pendente
          </span>
        </div>

        {/* Details */}
        <div className="space-y-1.5 text-xs text-gray-600 bg-gray-50 rounded-xl p-3">
          {emails[user.id] && (
            <div className="flex items-center gap-2">
              <AtSign size={12} className="text-gray-400 shrink-0" />
              <span className="truncate">{emails[user.id]}</span>
            </div>
          )}
          {user.telefone && (
            <div className="flex items-center gap-2">
              <Phone size={12} className="text-gray-400 shrink-0" />
              <span>{user.telefone}</span>
            </div>
          )}
          {user.cnpj && (
            <div className="flex items-center gap-2">
              <FileText size={12} className="text-gray-400 shrink-0" />
              <span className="font-mono">{user.cnpj}</span>
            </div>
          )}
          <div className="flex items-center gap-2">
            <CalendarDays size={12} className="text-gray-400 shrink-0" />
            <span>Solicitado em {fmtDate(user.created_at)}</span>
          </div>
        </div>

        {/* Actions */}
        <div className="flex gap-2">
          <button
            onClick={() => setStatus(user.id, 'ativo')}
            disabled={!!isBusy}
            className="flex-1 flex items-center justify-center gap-1.5 bg-green-500 hover:bg-green-600 text-white font-semibold py-2.5 rounded-xl text-sm disabled:opacity-60 transition-colors"
          >
            {isBusy === 'ativo'
              ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              : <><UserCheck size={15} /> Aprovar acesso</>}
          </button>
          <button
            onClick={() => setStatus(user.id, 'recusado')}
            disabled={!!isBusy}
            className="flex-1 flex items-center justify-center gap-1.5 border-2 border-red-200 bg-red-50 hover:bg-red-100 text-red-600 font-semibold py-2.5 rounded-xl text-sm disabled:opacity-60 transition-colors"
          >
            {isBusy === 'recusado'
              ? <div className="w-4 h-4 border-2 border-red-400 border-t-transparent rounded-full animate-spin" />
              : <><UserX size={15} /> Recusar</>}
          </button>
        </div>
      </div>
    )
  }

  // ── Row for all-users table ──
  const STATUS_BADGE = {
    pendente:  { cls: 'bg-yellow-100 text-yellow-700', label: 'Pendente' },
    ativo:     { cls: 'bg-green-100 text-green-700',   label: 'Ativo' },
    recusado:  { cls: 'bg-red-100 text-red-600',       label: 'Recusado' },
  }

  const UserRow = ({ user }) => {
    const st = STATUS_BADGE[user.status] || STATUS_BADGE.pendente
    const [discVal, setDiscVal] = useState(user.desconto_comercial != null ? String(user.desconto_comercial) : '')
    return (
      <tr className="border-b border-gray-50 hover:bg-gray-50 transition-colors">
        <td className="px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-full bg-weg-blue/10 text-weg-blue flex items-center justify-center text-xs font-bold shrink-0">
              {initials(user.nome)}
            </div>
            <div className="min-w-0">
              <p className="font-semibold text-gray-900 text-sm truncate">{user.nome || '—'}</p>
              <p className="text-xs text-gray-400 truncate">{emails[user.id] || '—'}</p>
            </div>
          </div>
        </td>
        <td className="px-4 py-3 text-xs text-gray-500 hidden md:table-cell">
          <p>{user.empresa || '—'}</p>
          {user.cnpj && <p className="font-mono text-gray-400">{user.cnpj}</p>}
        </td>
        <td className="px-4 py-3 text-xs text-gray-500 hidden lg:table-cell">{user.telefone || '—'}</td>
        <td className="px-4 py-3">
          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${st.cls}`}>
            {st.label}
          </span>
        </td>
        <td className="px-4 py-3">
          <select
            value={user.role}
            onChange={e => setRole(user.id, e.target.value)}
            className="text-xs border border-gray-200 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-1 focus:ring-weg-blue"
          >
            <option value="cliente">Cliente</option>
            <option value="admin">Admin</option>
          </select>
        </td>
        <td className="px-4 py-3 hidden lg:table-cell">
          <div className="flex items-center gap-1">
            <input
              type="number"
              min="0"
              max="100"
              step="0.5"
              value={discVal}
              onChange={e => setDiscVal(e.target.value)}
              onBlur={() => setUserDesconto(user.id, discVal)}
              onKeyDown={e => e.key === 'Enter' && setUserDesconto(user.id, discVal)}
              placeholder={`${desconto}% ↩`}
              title={`Desconto individual. Vazio = usa desconto global (${desconto}%)`}
              className="w-16 text-xs border border-gray-200 rounded-lg px-2 py-1.5 bg-white focus:outline-none focus:ring-1 focus:ring-weg-blue text-center"
            />
            <span className="text-xs text-gray-400">%</span>
          </div>
          {user.desconto_comercial == null && (
            <p className="text-[10px] text-gray-400 mt-0.5">global ({desconto}%)</p>
          )}
        </td>
        <td className="px-4 py-3 text-xs text-gray-400 hidden md:table-cell">
          {new Date(user.created_at).toLocaleDateString('pt-BR')}
        </td>
        <td className="px-4 py-3">
          <div className="flex gap-1">
            {user.status !== 'ativo' && (
              <button onClick={() => setStatus(user.id, 'ativo')} title="Aprovar"
                className="p-1.5 rounded-lg bg-green-100 hover:bg-green-200 text-green-700">
                <CheckCircle2 size={14} />
              </button>
            )}
            {user.status !== 'recusado' && (
              <button onClick={() => setStatus(user.id, 'recusado')} title="Recusar"
                className="p-1.5 rounded-lg bg-red-100 hover:bg-red-200 text-red-600">
                <XCircle size={14} />
              </button>
            )}
            {user.status !== 'pendente' && (
              <button onClick={() => setStatus(user.id, 'pendente')} title="Marcar como pendente"
                className="p-1.5 rounded-lg bg-yellow-100 hover:bg-yellow-200 text-yellow-700">
                <Clock size={14} />
              </button>
            )}
          </div>
        </td>
      </tr>
    )
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2">
            <Users size={20} className="text-weg-blue" /> Gestão de Usuários
          </h3>
          <p className="text-xs text-gray-400 mt-0.5">
            {ativos.length} ativo{ativos.length !== 1 ? 's' : ''} · {pending.length} pendente{pending.length !== 1 ? 's' : ''} · atualiza automaticamente a cada 30s
          </p>
        </div>
        <button onClick={fetchUsers} className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-weg-blue px-3 py-2 rounded-lg hover:bg-gray-100 transition-colors">
          <RefreshCw size={14} /> Atualizar
        </button>
      </div>

      {/* Discount change toast */}
      {discMsg && (
        <div className="bg-green-50 border border-green-200 rounded-xl p-3 flex items-center gap-2 text-sm text-green-800">
          <CheckCircle2 size={15} className="text-green-600 shrink-0" />
          {discMsg}
        </div>
      )}

      {/* Loading / Error */}
      {loading && (
        <div className="flex items-center justify-center py-16">
          <div className="w-8 h-8 border-4 border-weg-blue border-t-transparent rounded-full animate-spin" />
        </div>
      )}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-center gap-2 text-red-700 text-sm">
          <AlertTriangle size={16} /> {error}
        </div>
      )}
      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-center gap-2 text-red-700 text-sm">
          <AlertTriangle size={16} /> {actionError}
        </div>
      )}

      {!loading && !error && (
        <>
          {/* ── Novas Solicitações ── */}
          <section>
            <div className="flex items-center gap-2 mb-3">
              <h4 className="font-bold text-gray-800 text-sm flex items-center gap-1.5">
                <Clock size={15} className="text-yellow-500" /> Novas Solicitações
              </h4>
              {pending.length > 0 && (
                <span className="bg-yellow-500 text-white text-xs font-bold px-2 py-0.5 rounded-full animate-pulse">
                  {pending.length}
                </span>
              )}
            </div>

            {pending.length === 0 ? (
              <div className="bg-green-50 border border-green-200 rounded-2xl py-10 text-center">
                <CheckCircle2 size={32} className="text-green-400 mx-auto mb-2" />
                <p className="text-green-700 font-semibold text-sm">Nenhuma solicitação pendente</p>
                <p className="text-green-500 text-xs mt-0.5">Todas as solicitações foram respondidas.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {pending.map(u => <PendingCard key={u.id} user={u} />)}
              </div>
            )}
          </section>

          {/* ── Todos os Usuários ── */}
          <section>
            <div className="flex items-center gap-3 mb-3">
              <h4 className="font-bold text-gray-800 text-sm flex items-center gap-1.5">
                <Users size={15} className="text-weg-blue" /> Todos os Usuários
              </h4>
              <div className="flex gap-2 text-xs">
                <span className="bg-green-100 text-green-700 px-2 py-0.5 rounded-full font-semibold">{ativos.length} ativos</span>
                <span className="bg-red-100 text-red-600 px-2 py-0.5 rounded-full font-semibold">{recusados.length} recusados</span>
              </div>
            </div>
            <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
              {users.length === 0 ? (
                <div className="py-14 text-center">
                  <Users size={36} className="text-gray-200 mx-auto mb-2" />
                  <p className="text-gray-400 text-sm">Nenhum usuário cadastrado.</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="bg-gray-50 border-b border-gray-200">
                        <th className="px-4 py-2.5 text-left text-xs font-semibold text-gray-500 uppercase">Nome / E-mail</th>
                        <th className="px-4 py-2.5 text-left text-xs font-semibold text-gray-500 uppercase hidden md:table-cell">Empresa / CNPJ</th>
                        <th className="px-4 py-2.5 text-left text-xs font-semibold text-gray-500 uppercase hidden lg:table-cell">Telefone</th>
                        <th className="px-4 py-2.5 text-left text-xs font-semibold text-gray-500 uppercase">Status</th>
                        <th className="px-4 py-2.5 text-left text-xs font-semibold text-gray-500 uppercase">Perfil</th>
                        <th className="px-4 py-2.5 text-left text-xs font-semibold text-gray-500 uppercase hidden lg:table-cell">Desconto</th>
                        <th className="px-4 py-2.5 text-left text-xs font-semibold text-gray-500 uppercase hidden md:table-cell">Cadastro</th>
                        <th className="px-4 py-2.5 w-28 text-left text-xs font-semibold text-gray-500 uppercase">Ações</th>
                      </tr>
                    </thead>
                    <tbody>{users.map(u => <UserRow key={u.id} user={u} />)}</tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          {/* ── Equipes por CNPJ ── */}
          {teams.length > 0 && (
            <section>
              <div className="flex items-center gap-2 mb-3">
                <h4 className="font-bold text-gray-800 text-sm flex items-center gap-1.5">
                  <Building2 size={15} className="text-indigo-500" /> Equipes por CNPJ
                </h4>
                <span className="bg-indigo-100 text-indigo-700 text-xs font-semibold px-2 py-0.5 rounded-full">
                  {teams.length} equipe{teams.length !== 1 ? 's' : ''}
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {teams.map(team => {
                  const activeM  = team.members.filter(m => m.status === 'ativo')
                  const pendingM = team.members.filter(m => m.status === 'pendente')
                  return (
                    <div key={team.cnpj} className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
                      <div className="bg-indigo-50 border-b border-indigo-100 px-4 py-3 flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-bold text-gray-900 text-sm truncate">
                            {team.empresa || 'Empresa sem nome'}
                          </p>
                          <p className="font-mono text-xs text-gray-400 mt-0.5">{team.cnpj}</p>
                        </div>
                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <span className="text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded-full font-semibold">
                            {activeM.length} ativo{activeM.length !== 1 ? 's' : ''}
                          </span>
                          {pendingM.length > 0 && (
                            <span className="text-xs bg-yellow-100 text-yellow-700 px-2 py-0.5 rounded-full font-semibold animate-pulse">
                              {pendingM.length} pendente{pendingM.length !== 1 ? 's' : ''}
                            </span>
                          )}
                        </div>
                      </div>
                      <ul className="divide-y divide-gray-50 px-4 py-2">
                        {team.members.map(m => {
                          const st =
                            m.status === 'ativo'   ? { cls: 'bg-green-100 text-green-700',   dot: 'bg-green-400'  } :
                            m.status === 'recusado' ? { cls: 'bg-red-100 text-red-600',       dot: 'bg-red-400'    } :
                                                      { cls: 'bg-yellow-100 text-yellow-700', dot: 'bg-yellow-400' }
                          return (
                            <li key={m.id} className="flex items-center justify-between py-2 gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <div className={`w-2 h-2 rounded-full shrink-0 ${st.dot}`} />
                                <div className="min-w-0">
                                  <p className="text-sm font-medium text-gray-800 truncate">{m.nome || '—'}</p>
                                  <p className="text-xs text-gray-400 truncate">{emails[m.id] || ''}</p>
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${st.cls}`}>
                                  {m.status === 'ativo' ? 'Ativo' : m.status === 'recusado' ? 'Recusado' : 'Pendente'}
                                </span>
                                {m.status === 'pendente' && (
                                  <button
                                    onClick={() => setStatus(m.id, 'ativo')}
                                    disabled={!!acting[m.id]}
                                    title="Aprovar"
                                    className="p-1 rounded-lg bg-green-100 hover:bg-green-200 text-green-700 disabled:opacity-50"
                                  >
                                    {acting[m.id] ? <div className="w-3 h-3 border-2 border-green-500 border-t-transparent rounded-full animate-spin" /> : <CheckCircle2 size={13} />}
                                  </button>
                                )}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )
                })}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}

// ─── Dashboard Panel ──────────────────────────────────────────────────────────
function DashboardPanel({ onGoToTab }) {
  const { products: catalogo } = useProducts()
  const previsoesRevisar = useMemo(() => produtosParaRevisar(catalogo), [catalogo])
  const [stats, setStats] = useState(null)
  const [recentQuotes, setRecentQuotes] = useState([])
  const [loading, setLoading] = useState(true)

  const fmt = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

  useEffect(() => {
    const load = async () => {
      const [quotesRes, activeRes, pendingRes] = await Promise.all([
        supabase.from('quotes').select('id, status, total_final, kwp, created_at, nome_projeto, data, profiles:user_id(nome, empresa)').order('created_at', { ascending: false }),
        supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('status', 'ativo').neq('role', 'admin'),
        supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('status', 'pendente'),
      ])

      const quotes = quotesRes.data || []
      const byStatus = (s) => quotes.filter(q => q.status === s).length
      const totalReceita = quotes.reduce((sum, q) => sum + (q.total_final || 0), 0)
      const totalKwp = quotes.reduce((sum, q) => sum + (parseFloat(q.kwp) || 0), 0)
      const fechados   = quotes.filter(q => ['fechado', 'faturado', 'em_transporte', 'implantado'].includes(q.status))
      const perdidos   = quotes.filter(q => q.status === 'perdida')

      setStats({
        total: quotes.length,
        rascunho: byStatus('rascunho'),
        aguardando: byStatus('aguardando_desconto'),
        aprovada: byStatus('aprovada'),
        recusada: byStatus('recusada'),
        fechado: byStatus('fechado'),
        faturado: byStatus('faturado'),
        em_transporte: byStatus('em_transporte'),
        implantado: byStatus('implantado'),
        perdida: byStatus('perdida'),
        receita: totalReceita,
        kwp: totalKwp,
        valorFechados: fechados.reduce((s, q) => s + (q.total_final || 0), 0),
        kwpFechados: fechados.reduce((s, q) => s + (parseFloat(q.kwp) || 0), 0),
        valorPerdidos: perdidos.reduce((s, q) => s + (q.total_final || 0), 0),
        clientesAtivos: activeRes.count || 0,
        clientesPendentes: pendingRes.count || 0,
      })
      setRecentQuotes(quotes.slice(0, 8))
      setLoading(false)
    }
    load()
  }, [])

  if (loading) return (
    <div className="flex items-center justify-center py-20">
      <div className="w-8 h-8 border-4 border-weg-blue border-t-transparent rounded-full animate-spin" />
    </div>
  )

  const statCards = [
    { label: 'Total de cotações',    value: stats.total,                icon: FileText,    color: 'blue',   sub: `${stats.kwp.toFixed(1)} kWp total` },
    { label: 'Valor em cotações',    value: fmt(stats.receita),         icon: DollarSign,  color: 'green',  sub: 'soma dos totais' },
    { label: 'Descontos pendentes',  value: stats.aguardando,           icon: BadgePercent,color: 'yellow', sub: 'aguardando resposta', onClick: () => onGoToTab('cotacoes') },
    { label: 'Clientes ativos',      value: stats.clientesAtivos,       icon: Users,       color: 'indigo', sub: `${stats.clientesPendentes} aguardando aprovação`, onClick: stats.clientesPendentes > 0 ? () => onGoToTab('usuarios') : undefined },
    { label: 'Kits Fechados',        value: stats.fechado + (stats.faturado||0) + (stats.em_transporte||0) + stats.implantado, icon: Package, color: 'orange', sub: `${fmt(stats.valorFechados)} · ${stats.kwpFechados.toFixed(1)} kWp`, onClick: () => onGoToTab('kits_fechados') },
    { label: 'Kits Perdidos',        value: stats.perdida,              icon: XCircle,     color: 'red',    sub: fmt(stats.valorPerdidos), onClick: stats.perdida > 0 ? () => onGoToTab('kits_fechados') : undefined },
  ]

  const colorMap = {
    blue:   { card: 'bg-blue-50 border-blue-200',     icon: 'bg-weg-blue text-white',    val: 'text-weg-blue' },
    green:  { card: 'bg-green-50 border-green-200',   icon: 'bg-green-600 text-white',   val: 'text-green-700' },
    yellow: { card: 'bg-yellow-50 border-yellow-200', icon: 'bg-yellow-500 text-white',  val: 'text-yellow-700' },
    indigo: { card: 'bg-indigo-50 border-indigo-200', icon: 'bg-indigo-600 text-white',  val: 'text-indigo-700' },
    orange: { card: 'bg-orange-50 border-orange-200', icon: 'bg-orange-500 text-white',  val: 'text-orange-600' },
    red:    { card: 'bg-red-50 border-red-200',       icon: 'bg-red-500 text-white',     val: 'text-red-600' },
  }

  const STATUS_META = {
    rascunho:            { label: 'Rascunhos',              cls: 'bg-gray-200',    text: 'text-gray-600',   count: stats.rascunho },
    aguardando_desconto: { label: 'Aguardando desconto',    cls: 'bg-yellow-400',  text: 'text-yellow-700', count: stats.aguardando },
    aprovada:            { label: 'Desconto aprovado',      cls: 'bg-green-500',   text: 'text-green-700',  count: stats.aprovada },
    recusada:            { label: 'Recusado',               cls: 'bg-red-400',     text: 'text-red-600',    count: stats.recusada },
    fechado:             { label: 'Kits fechados',          cls: 'bg-orange-400',  text: 'text-orange-600', count: stats.fechado },
    // faturado/em_transporte faltavam aqui — já entravam na soma do card
    // "Kits Fechados" acima, mas sumiam desse detalhamento por status (as
    // barras nunca somavam o total real mostrado).
    faturado:            { label: 'Faturados',               cls: 'bg-sky-400',     text: 'text-sky-700',    count: stats.faturado },
    em_transporte:       { label: 'Em transporte',           cls: 'bg-violet-400',  text: 'text-violet-700', count: stats.em_transporte },
    implantado:          { label: 'Implantados',            cls: 'bg-emerald-500', text: 'text-emerald-700',count: stats.implantado },
    perdida:             { label: 'Propostas perdidas',     cls: 'bg-red-300',     text: 'text-red-500',    count: stats.perdida },
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <TrendingUp size={20} className="text-weg-blue" />
        <h3 className="font-bold text-gray-900 text-lg">Dashboard</h3>
      </div>

      {previsoesRevisar.length > 0 && (
        <button
          onClick={() => onGoToTab('produtos')}
          className="w-full text-left flex items-start gap-3 bg-amber-50 border border-amber-300 rounded-xl px-4 py-3 hover:bg-amber-100 transition-colors"
        >
          <AlertTriangle size={18} className="text-amber-600 shrink-0 mt-0.5" />
          <span className="text-sm text-amber-900">
            <strong>{previsoesRevisar.length} previs{previsoesRevisar.length === 1 ? 'ão' : 'ões'} de estoque pra revisar</strong>
            {previsoesRevisar.some(r => r.dias < 0) && <> — {previsoesRevisar.filter(r => r.dias < 0).length} já vencida{previsoesRevisar.filter(r => r.dias < 0).length === 1 ? '' : 's'}</>}
            <span className="block text-xs text-amber-800 mt-0.5">
              Confirme se o material chegou ou ajuste a data em Produtos → Disponibilidade de Materiais.
            </span>
          </span>
        </button>
      )}

      {/* Stat cards */}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
        {statCards.map(c => {
          const cm = colorMap[c.color]
          const Icon = c.icon
          return (
            <div
              key={c.label}
              onClick={c.onClick}
              className={`rounded-xl border p-4 ${cm.card} ${c.onClick ? 'cursor-pointer hover:shadow-md transition-shadow' : ''}`}
            >
              <div className="flex items-start justify-between mb-3">
                <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${cm.icon}`}>
                  <Icon size={17} />
                </div>
                {c.onClick && <span className="text-xs text-gray-400 underline">Ver</span>}
              </div>
              <p className={`text-2xl font-extrabold ${cm.val}`}>{c.value}</p>
              <p className="text-xs font-semibold text-gray-600 mt-0.5">{c.label}</p>
              <p className="text-xs text-gray-400 mt-0.5">{c.sub}</p>
            </div>
          )
        })}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Status breakdown */}
        <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-5">
          <h4 className="font-bold text-gray-800 mb-4 flex items-center gap-2">
            <Activity size={16} className="text-weg-blue" /> Cotações por status
          </h4>
          <div className="space-y-3">
            {Object.entries(STATUS_META).map(([key, m]) => (
              <div key={key}>
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className={`font-medium ${m.text}`}>{m.label}</span>
                  <span className="font-bold text-gray-700">{m.count}</span>
                </div>
                <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${m.cls}`}
                    style={{ width: stats.total > 0 ? `${(m.count / stats.total) * 100}%` : '0%' }}
                  />
                </div>
              </div>
            ))}
          </div>
          <p className="text-xs text-gray-400 mt-4 text-right">{stats.total} {stats.total === 1 ? 'cotação' : 'cotações'} no total</p>
        </div>

        {/* Recent quotes */}
        <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-5">
          <div className="flex items-center justify-between mb-4">
            <h4 className="font-bold text-gray-800 flex items-center gap-2">
              <Clock size={16} className="text-weg-blue" /> Atividade recente
            </h4>
            <button onClick={() => onGoToTab('cotacoes')} className="text-xs text-weg-blue hover:underline">
              Ver todas
            </button>
          </div>
          <div className="space-y-2.5">
            {recentQuotes.length === 0 && (
              <p className="text-xs text-gray-400 text-center py-6">Nenhuma cotação ainda.</p>
            )}
            {recentQuotes.map(q => {
              const kitData = q.data || {}
              const statusCls = QUOTE_STATUS_CLS[q.status] || 'bg-gray-100 text-gray-500'

              return (
                <div key={q.id} className="flex items-start gap-3 py-2 border-b border-gray-50 last:border-0">
                  <div className="w-8 h-8 rounded-lg bg-blue-50 flex items-center justify-center shrink-0 mt-0.5">
                    <Sun size={14} className="text-weg-blue" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-semibold text-gray-800 truncate">
                      {q.nome_projeto || `Kit ${q.kwp} kWp`}
                    </p>
                    <p className="text-xs text-gray-400">
                      {q.profiles?.nome || '—'}{q.profiles?.empresa ? ` · ${q.profiles.empresa}` : ''}
                    </p>
                    {kitData.panel && (
                      <p className="text-xs text-gray-400">
                        ☀️ {kitData.panelQty}× {kitData.panel.nome}
                      </p>
                    )}
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-xs font-bold text-gray-700">{fmt(q.total_final)}</p>
                    <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full ${statusCls}`}>
                      {QUOTE_STATUS_LABEL[q.status] || q.status}
                    </span>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

// Aviso de modelo descontinuado — mesma lista de MinhasCotacoesPage.jsx
// (mantida separada pra não acoplar os dois arquivos por um detalhe cosmético).
const DISCONTINUED_NOTE = { 'CB.?100': 'Modelo substituído por SBW200 CB115' }
function deprecationNote(produto) {
  if (!produto) return null
  for (const pattern in DISCONTINUED_NOTE) {
    if (new RegExp(`\\b${pattern}\\b`, 'i').test(produto)) return DISCONTINUED_NOTE[pattern]
  }
  return null
}

// ─── Kit Items Table (Admin) ──────────────────────────────────────────────────
function AdminKitItems({ items }) {
  const [open, setOpen] = useState(false)
  const fmt = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

  return (
    <div className="border-t border-gray-100">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between px-4 py-2 text-xs font-semibold text-gray-500 hover:bg-gray-50 transition-colors"
      >
        <span className="flex items-center gap-1.5">
          <Package size={12} /> Composição do kit ({items.length} iten{items.length !== 1 ? 's' : ''})
        </span>
        {open ? <ChevronDown size={13} className="rotate-180" /> : <ChevronDown size={13} />}
      </button>

      {open && (
        <div className="px-4 pb-3">
          <div className="rounded-lg border border-gray-100 overflow-hidden">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-100">
                  <th className="text-left px-3 py-1.5 font-semibold text-gray-500">Item</th>
                  <th className="text-left px-3 py-1.5 font-semibold text-gray-500 hidden md:table-cell">Produto</th>
                  <th className="text-center px-3 py-1.5 font-semibold text-gray-500">Qtd</th>
                  <th className="text-right px-3 py-1.5 font-semibold text-gray-500 hidden sm:table-cell">Unit.</th>
                  <th className="text-right px-3 py-1.5 font-semibold text-gray-500">Total</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item, i) => (
                  <tr key={i} className="border-b border-gray-50 last:border-0">
                    <td className="px-3 py-1.5 text-gray-600 font-medium">{item.label}</td>
                    <td className="px-3 py-1.5 text-gray-400 hidden md:table-cell max-w-[160px]">
                      <div className="truncate">{item.produto}</div>
                      {deprecationNote(item.produto) && (
                        <div className="text-[10px] font-semibold text-amber-600">⚠ {deprecationNote(item.produto)}</div>
                      )}
                    </td>
                    <td className="px-3 py-1.5 text-center font-bold text-gray-700">{item.qty}</td>
                    <td className="px-3 py-1.5 text-right text-gray-400 hidden sm:table-cell">{fmt(item.unit_price)}</td>
                    <td className="px-3 py-1.5 text-right font-bold text-gray-800">{fmt(item.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Quote Management ─────────────────────────────────────────────────────────
function getAdminBorderCls(status) {
  if (status === 'perdida' || status === 'recusada') return 'border-l-red-400'
  if (status === 'implantado')          return 'border-l-emerald-400'
  if (status === 'em_transporte')       return 'border-l-violet-400'
  if (status === 'faturado')            return 'border-l-sky-400'
  if (status === 'fechado')             return 'border-l-orange-400'
  if (status === 'aprovada')            return 'border-l-green-400'
  if (status === 'aguardando_desconto') return 'border-l-yellow-400'
  if (status === 'em_analise' || status === 'enviada') return 'border-l-blue-400'
  return 'border-l-gray-300'
}

const ADMIN_DOT_COLOR = {
  rascunho:            '#d1d5db',
  enviada:             '#60a5fa',
  em_analise:          '#60a5fa',
  aguardando_desconto: '#fbbf24',
  aprovada:            '#22c55e',
  recusada:            '#f87171',
  fechado:             '#fb923c',
  faturado:            '#0ea5e9',
  em_transporte:       '#8b5cf6',
  implantado:          '#10b981',
  perdida:             '#f87171',
}

const FUNIL_COLUMNS = [
  { key: 'em_analise',    label: 'Em análise',        color: '#60a5fa', keys: ['em_analise', 'enviada', 'rascunho', 'aguardando_desconto', 'aprovada', 'recusada'] },
  { key: 'fechado',       label: 'Kit Fechado',        color: '#fb923c', keys: ['fechado'] },
  { key: 'implantado',    label: 'Pedido Implantando', color: '#6366f1', keys: ['implantado'] },
  { key: 'faturado',      label: 'Pedido Faturado',    color: '#0ea5e9', keys: ['faturado'] },
  { key: 'em_transporte', label: 'Em Transporte',      color: '#10b981', keys: ['em_transporte'] },
]

function QuoteManagement({ onLoadQuote }) {
  const { tableInfo, condicoes } = useProducts()
  const [quotes, setQuotes] = useState([])
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState('all')
  const [viewMode, setViewMode] = useState('cards')
  // Unificar / comparar cotações (mesmo fluxo de Minhas Cotações)
  const [unifyMode, setUnifyMode]         = useState(false)
  const [unifySelected, setUnifySelected] = useState(() => new Set())
  const [showUnifyModal, setShowUnifyModal]   = useState(false)
  const [showCompareModal, setShowCompareModal] = useState(false)
  const [openGroups, setOpenGroups] = useState(() => new Set())
  const toggleUnifySelected = (id) => setUnifySelected(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })
  const exitUnifyMode = () => { setUnifyMode(false); setUnifySelected(new Set()) }
  const [draggingId, setDraggingId]   = useState(null)
  const [dragOverCol, setDragOverCol] = useState(null)
  const [dragConfirm, setDragConfirm] = useState(null)
  const [dragInputValue, setDragInputValue] = useState('')
  const [approvingId, setApprovingId] = useState(null)
  const [approveDiscount, setApproveDiscount] = useState('')
  const [approveMsg, setApproveMsg] = useState('')
  const [approveError, setApproveError] = useState('')
  const [rejectingId, setRejectingId] = useState(null)
  const [rejectMsg, setRejectMsg] = useState('')
  const [rejectError, setRejectError] = useState('')
  const [rejectSending, setRejectSending] = useState(false)
  const [printingQuote, setPrintingQuote] = useState(null)
  const [sharingQuote, setSharingQuote] = useState(null)
  const [revisingQuote, setRevisingQuote] = useState(null)
  const [compareRevs, setCompareRevs] = useState(null) // { a, b } — item 34
  const [revisingSaving, setRevisingSaving] = useState(false)
  const [revisingError, setRevisingError]   = useState('')
  const [actionError, setActionError] = useState('')
  const flashActionError = (msg) => { setActionError(msg); setTimeout(() => setActionError(''), 6000) }
  const [revisingSuccessData, setRevisingSuccessData] = useState(null)
  const [revisingCountdown, setRevisingCountdown] = useState(4)

  useEffect(() => {
    if (!revisingSuccessData) return
    if (revisingCountdown <= 0) { setRevisingSuccessData(null); setRevisingQuote(null); return }
    const id = setTimeout(() => setRevisingCountdown(c => c - 1), 1000)
    return () => clearTimeout(id)
  }, [revisingSuccessData, revisingCountdown])


  const fetchQuotes = async (silent = false) => {
    if (!silent) setLoading(true)
    const { data, error } = await supabase
      .from('quotes')
      .select('*, profiles:user_id(nome, empresa, telefone, cnpj), quote_items(*)')
      .order('created_at', { ascending: false })
      .order('ordem', { foreignTable: 'quote_items' })
    if (error) {
      console.error('[fetchQuotes]', error)
      // Em silent (polling) não interrompe a tela — só na carga inicial.
      if (!silent) flashActionError(`Erro ao carregar cotações: ${error.message || 'tente recarregar a página.'}`)
    } else {
      setQuotes(data || [])
    }
    if (!silent) setLoading(false)
  }

  useEffect(() => {
    fetchQuotes()
    const id = setInterval(() => fetchQuotes(true), 30_000)
    return () => clearInterval(id)
  }, [])

  // Lista de preços de cada cotação × lista publicada agora (selo "Lista nova").
  // Só recarrega quando muda a versão de alguma cotação (não a cada polling).
  const [listaInfo, setListaInfo] = useState(null)
  const [listaModalQuote, setListaModalQuote] = useState(null)
  const versoesKey = quotes.map(q => `${q.id}:${q.current_version_id}:${q.status}`).join(',')
  useEffect(() => {
    if (!quotes.length) return
    loadListaInfo(quotes).then(setListaInfo).catch(e => console.warn('[listaInfo]', e?.message))
  }, [versoesKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Atualiza pra lista atual E registra como nova revisão no histórico da
  // cotação (data.revisoes), pro cliente poder comparar antes × depois.
  const handleRequoteComRevisao = async (q) => {
    const { data: res, error } = await supabase.rpc('requote_quote', { p_quote_id: q.id, p_reprice: true })
    if (error) { flashActionError(`Erro ao atualizar para a lista atual: ${error.message || 'tente novamente.'}`); return }
    const row = Array.isArray(res) ? res[0] : res
    const { data: novosItens } = await supabase.from('quote_items')
      .select('label, produto, codigo_sap, qty, unit, preco_unit, total').eq('quote_id', q.id).order('ordem')
    const kd = q.data || {}
    const prev = kd.revisoes || []
    const rev0 = !prev.some(r => r.revisao === 0) && (kd.revisao || 0) === 0 ? [{
      revisao: 0, data: q.created_at, total_final: q.total_final || 0, frete: q.frete_nome || '—',
      items: (q.quote_items || []).map(({ label, produto, codigo_sap, qty, unit, preco_unit, total }) => ({ label, produto, codigo_sap, qty, unit, preco_unit, total })),
    }] : []
    const novaRevisao = (kd.revisao || 0) + 1
    const novoData = {
      ...kd,
      revisao: novaRevisao,
      revisoes: [...rev0, ...prev, {
        revisao: novaRevisao, data: new Date().toISOString(), total_final: row?.total_final ?? q.total_final,
        frete: q.frete_nome || '—', items: novosItens || [],
        motivo: `Atualização para a ${listaInfo?.currentLabel || 'lista atual'}`,
      }],
    }
    const { error: e2 } = await supabase.from('quotes').update({ data: novoData }).eq('id', q.id)
    if (e2) flashActionError(`Preço atualizado, mas não registrou a revisão: ${e2.message}`)
    await fetchQuotes(true)
  }

  const updateQuote = async (id, patch) => {
    const { error } = await supabase.from('quotes').update(patch).eq('id', id)
    if (!error) setQuotes(qs => qs.map(q => q.id === id ? { ...q, ...patch } : q))
    return error
  }

  const confirmDragDrop = async () => {
    if (!dragConfirm || !dragInputValue.trim()) return
    const { quoteId, targetStatus, field } = dragConfirm
    const q = quotes.find(x => x.id === quoteId)
    const patch = { status: targetStatus, data: { ...(q?.data || {}), [field]: dragInputValue.trim() } }
    const error = await updateQuote(quoteId, patch)
    if (error) {
      console.error('[confirmDragDrop]', error)
      flashActionError(`Erro ao mover cotação: ${error.message || 'tente novamente.'}`)
      return
    }
    setDragConfirm(null)
    setDragInputValue('')
  }

  // Recalcula total_final no servidor a partir dos quote_items já persistidos
  // (preço vindo do catálogo publicado) — não mais uma matemática reversa
  // sobre o total_final que o cliente enviou, que herdava qualquer erro.
  const handleApprove = async (quote) => {
    const pct = parseFloat(approveDiscount.replace(',', '.'))
    if (isNaN(pct) || pct < 0 || pct > 100) {
      setApproveError('Informe um desconto válido entre 0 e 100%.')
      return
    }
    setApproveError('')
    const resposta = approveMsg.trim() || `Desconto especial aprovado para este kit.`

    const { data: result, error } = await supabase.rpc('approve_quote_discount', {
      p_quote_id: quote.id,
      p_pct: pct,
      p_resposta: resposta,
    })
    if (error) {
      console.error('[handleApprove]', error)
      setApproveError(`Erro ao aprovar: ${error.message || error.hint || error.code || 'erro desconhecido'}`)
      return
    }

    const row = Array.isArray(result) ? result[0] : result
    setQuotes(qs => qs.map(q => q.id === quote.id
      ? { ...q, status: 'aprovada', desconto_pct: pct, desconto_resposta: resposta, total_final: row?.total_final ?? q.total_final }
      : q
    ))

    setApprovingId(null)
    setApproveDiscount('')
    setApproveMsg('')
    setApproveError('')

    // Notifica cliente
    try { notifyDescontoAprovado({ quoteId: quote.id }) } catch (_) {}
  }

  const handleReject = async (quoteId) => {
    setRejectSending(true)
    setRejectError('')
    const quote = quotes.find(q => q.id === quoteId)
    const resposta = rejectMsg.trim() || 'Solicitação de desconto não aprovada.'
    const { error } = await supabase.rpc('reject_quote_discount', { p_quote_id: quoteId, p_resposta: resposta })
    setRejectSending(false)
    if (error) {
      console.error('[handleReject]', error)
      setRejectError(`Erro ao recusar: ${error.message || error.hint || error.code || 'erro desconhecido'}`)
      return
    }
    setQuotes(qs => qs.map(q => q.id === quoteId
      ? { ...q, status: 'recusada', desconto_pct: 0, desconto_resposta: resposta }
      : q
    ))
    setRejectingId(null)
    setRejectMsg('')
    setRejectError('')

    // Notifica cliente
    try {
      if (quote) notifyDescontoRecusado({ quoteId: quote.id })
    } catch (_) {}
  }

  // Trava/destrava o preço de uma cotação vencida: travada, o próximo save do
  // cliente mantém os valores da lista anterior em vez de reprecificar pela atual.
  const handleTogglePriceLock = async (quoteId, locked) => {
    const { error } = await supabase.rpc('override_price_lock', { p_quote_id: quoteId, p_locked: locked })
    if (error) {
      console.error('[handleTogglePriceLock]', error)
      flashActionError(`Erro ao ${locked ? 'travar' : 'destravar'} preço: ${error.message || 'tente novamente.'}`)
      return
    }
    setQuotes(qs => qs.map(q => q.id === quoteId ? { ...q, price_locked: locked } : q))
    if (locked) { try { notifyPrecoTravado({ quoteId }) } catch (_) {} }
  }

  // Revisão de cotações internas (feitas pelo admin pra cliente sem cadastro)
  // — mesma lógica de handleApplyEdit do InlineEditor em Minhas Cotações.
  const handleApplyRevisao = async (updatedData, selFrete, newTotal, dbItems, motivo) => {
    const quote = revisingQuote
    const kitData = quote.data || {}
    setRevisingSaving(true)
    setRevisingError('')

    const novaRevisao = (kitData.revisao || 0) + 1
    const freteNome    = selFrete?.nome || quote.frete_nome || '—'
    const fretePct     = selFrete?.acrescimo || quote.frete_pct || 1

    const prevRevisoes = kitData.revisoes || []
    const jaTemRev0     = prevRevisoes.some(r => r.revisao === 0)
    const snapshotRev0 = (!jaTemRev0 && (kitData.revisao || 0) === 0) ? {
      revisao:     0,
      data:        quote.created_at,
      total_final: quote.total_final || 0,
      frete:       quote.frete_nome || '—',
      items:       (quote.quote_items || []).map(
        ({ label, produto, codigo_sap, qty, unit, preco_unit, total }) =>
          ({ label, produto, codigo_sap, qty, unit, preco_unit, total })
      ),
    } : null

    const historicoRevisao = {
      revisao:     novaRevisao,
      data:        new Date().toISOString(),
      total_final: newTotal ?? quote.total_final ?? 0,
      frete:       freteNome,
      items:       dbItems || [],
      motivo:      motivo?.trim() || null,
    }
    const newData = {
      ...updatedData,
      revisao:  novaRevisao,
      revisoes: [...(snapshotRev0 ? [snapshotRev0] : []), ...prevRevisoes, historicoRevisao],
    }

    const { error } = await supabase.rpc('save_quote_with_items', {
      p_quote_id:     quote.id,
      p_nome_projeto: null,
      p_kit_type:     null,
      p_kwp:          null,
      p_desconto_pct: null,
      p_frete_nome:   freteNome,
      p_frete_pct:    fretePct,
      p_status:       null,
      p_kit_data:     newData,
      p_items:        dbItems || [],
    })

    setRevisingSaving(false)
    if (error) {
      console.error('[handleApplyRevisao]', error)
      setRevisingError(error.message || error.hint || error.code || 'Erro desconhecido ao salvar.')
      return
    }

    await fetchQuotes(true)
    setRevisingCountdown(4)
    setRevisingSuccessData(newData)
  }

  // Atalho rápido para cotação vencida: reprecifica pela lista vigente (e
  // renova a validade) ou só renova a validade mantendo o preço atual.
  const [requotingId, setRequotingId] = useState(null)
  const handleRequote = async (quoteId, reprice) => {
    setRequotingId(quoteId)
    const { data, error } = await supabase.rpc('requote_quote', { p_quote_id: quoteId, p_reprice: reprice })
    setRequotingId(null)
    if (error) {
      console.error('[handleRequote]', error)
      flashActionError(`Erro ao atualizar preço: ${error.message || 'tente novamente.'}`)
      return
    }
    const row = Array.isArray(data) ? data[0] : data
    if (!row) return
    setQuotes(qs => qs.map(q => q.id === quoteId ? {
      ...q,
      subtotal: row.subtotal,
      total_final: row.total_final,
      valid_until: row.valid_until,
      price_locked: reprice ? false : q.price_locked,
    } : q))
  }

  // Associa uma cotação feita pelo admin (cliente sem cadastro na época) à
  // conta real do cliente, depois que ele se cadastrou.
  const [associatingId, setAssociatingId] = useState(null)
  const [assocSearch, setAssocSearch]     = useState('')
  const [assocResults, setAssocResults]   = useState([])
  const [assocSearching, setAssocSearching] = useState(false)

  const searchAssocClientes = async (q) => {
    setAssocSearch(q)
    if (!q || q.trim().length < 2) { setAssocResults([]); return }
    setAssocSearching(true)
    const term = `%${q.trim()}%`
    const { data: rows } = await supabase
      .from('profiles')
      .select('id, nome, empresa, cnpj, telefone, email')
      .eq('role', 'cliente')
      .or(`nome.ilike.${term},empresa.ilike.${term},cnpj.ilike.${term},telefone.ilike.${term}`)
      .limit(10)
    setAssocResults(rows || [])
    setAssocSearching(false)
  }

  const handleAssociarCliente = async (quoteId, clienteId) => {
    const { error } = await supabase.rpc('associar_cotacao_a_cliente', { p_quote_id: quoteId, p_cliente_id: clienteId })
    if (error) {
      console.error('[handleAssociarCliente]', error)
      flashActionError(`Erro ao associar cliente: ${error.message || 'tente novamente.'}`)
      return
    }
    setQuotes(qs => qs.map(q => q.id === quoteId ? { ...q, data: { ...(q.data || {}), clienteCadastrado: true } } : q))
    setAssociatingId(null)
    setAssocSearch('')
    setAssocResults([])
  }

  const STATUS_COLOR = {
    rascunho:             'bg-gray-100 text-gray-600',
    enviada:              'bg-blue-100 text-blue-700',
    em_analise:           'bg-blue-100 text-blue-700',
    aguardando_desconto:  'bg-yellow-100 text-yellow-700',
    aprovada:             'bg-green-100 text-green-700',
    recusada:             'bg-red-100 text-red-700',
    fechado:              'bg-orange-100 text-orange-700',
    faturado:             'bg-sky-100 text-sky-700',
    em_transporte:        'bg-violet-100 text-violet-700',
    implantado:           'bg-emerald-100 text-emerald-700',
    perdida:              'bg-red-100 text-red-600',
  }
  // Mesmo mapa usado no feed "Atividade recente" do Dashboard (QUOTE_STATUS_LABEL,
  // no topo do arquivo) — evita as duas telas divergirem de novo.
  const STATUS_LABEL = QUOTE_STATUS_LABEL

  const [confirmingImplantId, setConfirmingImplantId] = useState(null)
  const handleConfirmImplantacao = async (quoteId, newStatus = 'implantado') => {
    const error = await updateQuote(quoteId, { status: newStatus })
    if (error) {
      console.error('[handleConfirmImplantacao]', error)
      flashActionError(`Erro ao atualizar status do pedido: ${error.message || 'tente novamente.'}`)
      return
    }
    setConfirmingImplantId(null)
  }

  const [search, setSearch] = useState('')
  const [expandedId, setExpandedId] = useState(null)

  const pendingDiscount = quotes.filter(q => q.status === 'aguardando_desconto')
  const pendingImplant  = quotes.filter(q => ['fechado', 'faturado', 'em_transporte'].includes(q.status))

  const byStatus = filter === 'all'
    ? quotes
    : filter === 'feitas_pelo_adm'
      ? quotes.filter(q => q.data?.criadoPorAdmin)
      : quotes.filter(q => q.status === filter)
  const matchSearch = (q, s) =>
    (q.profiles?.cnpj || '').replace(/\D/g, '').includes(s.replace(/\D/g, '')) ||
    (q.profiles?.nome || '').toLowerCase().includes(s) ||
    (q.profiles?.empresa || '').toLowerCase().includes(s) ||
    (q.data?.numero_orcamento || '').toLowerCase().includes(s)
  const filtered = search.trim()
    ? byStatus.filter(q => matchSearch(q, search.trim().toLowerCase()))
    : byStatus
  // Para o funil: ignora o filtro de status (pills), aplica só a busca
  const funilQuotes = search.trim()
    ? quotes.filter(q => matchSearch(q, search.trim().toLowerCase()))
    : quotes

  if (loading) return (
    <div className="flex items-center justify-center py-16">
      <div className="w-8 h-8 border-4 border-weg-blue border-t-transparent rounded-full animate-spin" />
    </div>
  )

  const fmt = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

  const selectedQuotes = quotes.filter(q => unifySelected.has(q.id))
  // Unificar só cotações do MESMO CNPJ (evita juntar clientes diferentes
  // numa proposta/faturamento só). Comparar continua livre.
  const unifyCheck = checkUnifyCnpj(selectedQuotes)
  const bloqueiaUnificar = selectedQuotes.length >= 2 && !unifyCheck.ok

  // Visão "Por cliente": grupos por CNPJ (ou nome, se sem cadastro)
  const clientGroups = viewMode === 'clientes' ? groupQuotesByClient(filtered) : []
  const toggleGroup = key => setOpenGroups(prev => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key); else next.add(key)
    return next
  })
  const selectGroup = g => setUnifySelected(prev => {
    const next = new Set(prev)
    const todas = g.quotes.every(q => next.has(q.id))
    g.quotes.forEach(q => { if (todas) next.delete(q.id); else next.add(q.id) })
    return next
  })

  // Painel de aprovar/alterar desconto. O % digitado é o desconto TOTAL da
  // cotação (substitui o atual — ex: cliente com desconto comercial de 25%
  // já nasce com 25%; aprovar 25% não muda nada). Mostra o atual e o novo
  // total ao vivo, com a mesma fórmula do servidor (compute_total_final).
  const renderApprovePanel = (q) => {
    const atualPct = Number(q.desconto_pct || 0)
    const novoPct = parseFloat(String(approveDiscount).replace(',', '.'))
    const valido = !isNaN(novoPct) && novoPct >= 0 && novoPct <= 100
    const novoTotal = valido && q.subtotal ? computeTotalFinal(q.subtotal, novoPct, q.frete_pct || 1) : null
    const diff = novoTotal != null ? round2(novoTotal - (q.total_final || 0)) : null
    return (
      <div className="space-y-2" onClick={e => e.stopPropagation()}>
        <p className="text-xs text-gray-600">
          Desconto atual: <strong>{atualPct.toLocaleString('pt-BR')}%</strong> → total <strong>{fmt(q.total_final)}</strong>.
          <span className="block text-gray-500">O valor abaixo é o desconto <strong>total</strong> da cotação (substitui o atual, não soma).</span>
        </p>
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-xs text-gray-700 whitespace-nowrap">Novo desconto (%):</label>
          <input type="number" min="0" max="100" step="0.5"
            value={approveDiscount} onChange={e => { setApproveDiscount(e.target.value); setApproveError('') }}
            className={`w-24 border rounded-lg px-2 py-1 text-sm ${approveError ? 'border-red-400 ring-1 ring-red-200' : 'border-gray-300'}`}
            placeholder="ex: 30" autoFocus />
          {novoTotal != null && (
            <span className="text-xs text-gray-700">
              novo total <strong className="text-gray-900">{fmt(novoTotal)}</strong>
              {diff !== 0 && <span className={diff < 0 ? 'text-green-700' : 'text-red-600'}> ({diff < 0 ? '−' : '+'}{fmt(Math.abs(diff))})</span>}
            </span>
          )}
        </div>
        {valido && novoPct === atualPct && (
          <p className="text-xs text-amber-700 font-semibold">Igual ao desconto atual — o valor da cotação não vai mudar.</p>
        )}
        {valido && novoPct < atualPct && (
          <p className="text-xs text-red-600 font-semibold">Menor que o desconto atual — o valor da cotação vai SUBIR.</p>
        )}
        {approveError && <p className="text-xs text-red-600 font-medium">{approveError}</p>}
        <textarea value={approveMsg} onChange={e => setApproveMsg(e.target.value)}
          rows={2} placeholder="Mensagem para o cliente (opcional)"
          className="w-full text-xs border border-gray-300 rounded-lg px-3 py-2 resize-none" />
        <div className="flex gap-2">
          <button onClick={() => handleApprove(q)}
            className="bg-green-600 hover:bg-green-700 text-white text-xs font-semibold px-4 py-2 rounded-lg flex items-center gap-1">
            <Check size={12} /> {q.status === 'aguardando_desconto' ? 'Aprovar e enviar' : 'Salvar desconto e avisar cliente'}
          </button>
          <button onClick={() => { setApprovingId(null); setApproveError('') }} className="text-xs text-gray-500 px-3 py-2 rounded-lg hover:bg-gray-100">Cancelar</button>
        </div>
      </div>
    )
  }

  // Card de uma cotação — usado na visão Cards e dentro de cada cliente
  const renderQuoteCard =q => {
            const kd = q.data || {}
            const isExpanded = expandedId === q.id
            const rev = kd.revisao || 0
            const borderCls = getAdminBorderCls(q.status)

            return (
              <div key={q.id} className={`bg-white rounded-xl border border-gray-100 border-l-4 ${borderCls} shadow-sm overflow-hidden transition-shadow hover:shadow-md`}>

                {/* ── Card header (clicável) ── */}
                <div onClick={() => setExpandedId(isExpanded ? null : q.id)}
                  className="px-5 py-4 cursor-pointer">

                  {/* Linha 1: número + rev + status + data */}
                  <div className="flex flex-wrap items-center gap-2 mb-3">
                    {unifyMode && (
                      <button
                        onClick={e => { e.stopPropagation(); toggleUnifySelected(q.id) }}
                        className="text-weg-blue -ml-1"
                        aria-label={unifySelected.has(q.id) ? 'Desmarcar cotação' : 'Selecionar cotação'}
                      >
                        {unifySelected.has(q.id) ? <CheckSquare size={20} /> : <Square size={20} className="text-gray-300" />}
                      </button>
                    )}
                    <span className="font-mono font-bold text-base text-weg-blue">
                      {kd.numero_orcamento || q.id.slice(0, 8).toUpperCase()}
                    </span>
                    {rev > 0 && (
                      <span className="text-xs font-bold text-amber-600 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full">
                        Rev. {rev}
                      </span>
                    )}
                    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${STATUS_COLOR[q.status]}`}>
                      {STATUS_LABEL[q.status] || q.status}
                    </span>
                    {isUnificada(q) && (
                      <span className="text-xs font-bold text-violet-700 bg-violet-50 border border-violet-200 px-2 py-0.5 rounded-full">Unificada</span>
                    )}
                    {unificadaAtiva(q, quotes) && (
                      <span className="text-xs font-semibold text-violet-600 bg-white border border-violet-200 px-2 py-0.5 rounded-full">
                        Parte da {unificadaAtiva(q, quotes).numero}
                      </span>
                    )}
                    {listaDesatualizada(q, listaInfo) && (
                      <ListaNovaBadge
                        label={listaInfo.porQuote[q.id].label}
                        labelAtual={listaInfo.currentLabel}
                        onClick={() => setListaModalQuote(q)}
                      />
                    )}
                    {q.desconto_pct > 0 && (
                      <span className="text-xs font-semibold text-green-600 bg-green-50 border border-green-200 px-2 py-0.5 rounded-full">
                        -{q.desconto_pct}% desc.
                      </span>
                    )}
                    <span className="ml-auto text-xs text-gray-400 whitespace-nowrap">{fmtDt(q.created_at)}</span>
                  </div>

                  {/* Linha 2: cliente + financeiro */}
                  <div className="flex flex-wrap gap-4 justify-between">
                    {/* Info do cliente */}
                    <div className="flex flex-col gap-1 min-w-0">
                      <p className="font-semibold text-gray-900 text-sm truncate">
                        {q.profiles?.nome || kd.clienteNome || '—'}
                      </p>
                      <div className="flex flex-wrap gap-x-4 gap-y-0.5">
                        {q.profiles?.empresa && (
                          <span className="text-xs text-gray-500 flex items-center gap-1">
                            <Building2 size={11} /> {q.profiles.empresa}
                          </span>
                        )}
                        {q.profiles?.cnpj && (
                          <button onClick={e => { e.stopPropagation(); setSearch(q.profiles.cnpj) }}
                            className="text-xs text-weg-blue hover:underline font-mono flex items-center gap-1" title="Filtrar por CNPJ">
                            {q.profiles.cnpj}
                          </button>
                        )}
                        {q.profiles?.telefone && (
                          <span className="text-xs text-gray-400 flex items-center gap-1">
                            <Phone size={11} /> {q.profiles.telefone}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Info financeira */}
                    <div className="flex items-center gap-6 shrink-0">
                      <div className="text-center">
                        <p className="text-xs text-gray-400 mb-0.5">kWp</p>
                        <p className="font-bold text-gray-800 text-sm">{q.kwp}</p>
                      </div>
                      {q.frete_nome && (
                        <div className="text-center hidden sm:block">
                          <p className="text-xs text-gray-400 mb-0.5">Frete</p>
                          <p className="text-xs text-gray-600 max-w-[120px] truncate">{q.frete_nome}</p>
                        </div>
                      )}
                      <div className="text-right">
                        <p className="text-xs text-gray-400 mb-0.5">Total</p>
                        <p className="font-extrabold text-gray-900 text-base">{fmt(q.total_final)}</p>
                      </div>
                      <button
                        onClick={e => { e.stopPropagation(); setPrintingQuote(q) }}
                        title="Baixar proposta"
                        className="p-1.5 rounded-lg text-gray-400 hover:text-weg-blue hover:bg-blue-50 transition-colors ml-1"
                      >
                        <Download size={15} />
                      </button>
                      <div className="text-gray-300 ml-1">
                        {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                      </div>
                    </div>
                  </div>
                </div>

                {/* ── Painel expandido ── */}
                {isExpanded && (
                  <div className="border-t border-gray-100">
                    {(isUnificada(q) || textoFechamento(q) || textoCancelada(q) || unificadaAtiva(q, quotes)) && (
                      <div className="px-5 py-2.5 bg-violet-50/60 border-b border-violet-100 text-xs text-violet-900 space-y-0.5">
                        {isUnificada(q) && <p><strong>Proposta unificada</strong> — reúne {numerosOrigem(q).join(' + ')}. Fechar esta fecha todas juntas.</p>}
                        {!isUnificada(q) && unificadaAtiva(q, quotes) && (
                          <p>Faz parte da proposta unificada <strong>{unificadaAtiva(q, quotes).numero}</strong>. Fechar esta sozinha cancela a unificada.</p>
                        )}
                        {textoFechamento(q) && <p className="font-semibold">✔ {textoFechamento(q)}</p>}
                        {textoCancelada(q) && <p className="text-red-700 font-semibold">{textoCancelada(q)}</p>}
                      </div>
                    )}

                    {/* Itens do kit */}
                    {(q.quote_items || []).length > 0 && (
                      <div className="px-5 pt-4 pb-2 bg-gray-50/60">
                        <AdminKitItems items={q.quote_items} />
                      </div>
                    )}

                    {/* Dados extras */}
                    <div className="px-5 py-3 flex flex-wrap gap-4 text-xs text-gray-500 bg-gray-50/40 border-t border-gray-100">
                      {q.profiles?.empresa && <span>🏢 <strong>{q.profiles.empresa}</strong></span>}
                      {q.profiles?.cnpj    && <span>📋 {q.profiles.cnpj}</span>}
                      {q.profiles?.telefone && <span>📞 {q.profiles.telefone}</span>}
                      {q.frete_nome        && <span>🚛 {q.frete_nome}</span>}
                      {kd.ov_numero        && <span>📦 OV: <strong>{kd.ov_numero}</strong></span>}
                      {kd.criadoPorAdmin && (
                        <span className="text-amber-600">
                          🛠️ Feita por {kd.criadoPorAdminNome || 'equipe'} — Interno
                          {!kd.clienteCadastrado && ' (cliente sem cadastro)'}
                        </span>
                      )}
                      {kd.criadoPorAdmin && !kd.clienteCadastrado && associatingId !== q.id && (
                        <button
                          onClick={e => { e.stopPropagation(); setAssociatingId(q.id) }}
                          className="text-weg-blue hover:underline font-semibold"
                        >
                          Associar a cliente cadastrado
                        </button>
                      )}
                      {kd.criadoPorAdmin && !isUnificada(q) && (
                        <button
                          onClick={e => { e.stopPropagation(); setRevisingError(''); setRevisingQuote(q) }}
                          className="text-amber-700 hover:underline font-semibold flex items-center gap-1"
                        >
                          <Edit3 size={11} /> Revisar cotação
                        </button>
                      )}
                      {/* Enviar por WhatsApp (item 29) */}
                      <button
                        onClick={e => {
                          e.stopPropagation()
                          setSharingQuote(q)
                        }}
                        className="text-green-700 hover:underline font-semibold flex items-center gap-1"
                      >
                        <MessageCircle size={11} /> WhatsApp
                      </button>
                      {/* Duplicar cotação (item 30) — não vale pra unificada */}
                      {onLoadQuote && !isUnificada(q) && (
                        <button
                          onClick={e => {
                            e.stopPropagation()
                            onLoadQuote({
                              quoteData: { ...kd, numero_orcamento: undefined, revisao: 0, revisoes: [], clienteNome: '', clienteCidade: '', clienteUF: '' },
                              savedId: undefined,
                            })
                          }}
                          className="text-weg-blue hover:underline font-semibold flex items-center gap-1"
                        >
                          <Copy size={11} /> Duplicar
                        </button>
                      )}
                    </div>

                    {/* Histórico de revisões + comparar (item 34) */}
                    {(kd.revisoes || []).length > 0 && (
                      <div className="px-5 py-2.5 bg-gray-50/40 border-t border-gray-100 space-y-1" onClick={e => e.stopPropagation()}>
                        <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wide mb-1">Histórico de revisões</p>
                        {kd.revisoes.map((r, ri) => (
                          <div key={ri} className="flex items-center justify-between text-xs text-gray-500">
                            <span>
                              <strong className="text-purple-600">Rev. {r.revisao}</strong> — {fmtDt(r.data)}
                              {r.frete && <span className="text-gray-300"> · {r.frete}</span>}
                            </span>
                            <span className="flex items-center gap-2">
                              <span className="font-semibold text-gray-700">{fmt(r.total_final)}</span>
                              {ri > 0 && (
                                <button
                                  onClick={() => setCompareRevs({ a: kd.revisoes[ri - 1], b: r })}
                                  title="Comparar com a revisão anterior"
                                  className="p-1 rounded text-gray-400 hover:text-amber-600 hover:bg-amber-50"
                                >
                                  <GitCompare size={12} />
                                </button>
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {associatingId === q.id && (
                      <div className="px-5 py-3 bg-blue-50/50 border-t border-blue-100 space-y-2" onClick={e => e.stopPropagation()}>
                        <p className="text-xs font-semibold text-gray-700">Associar esta cotação a um cliente já cadastrado</p>
                        <input
                          value={assocSearch}
                          onChange={e => searchAssocClientes(e.target.value)}
                          placeholder="Buscar por nome, empresa, CNPJ ou telefone…"
                          className="w-full text-sm border border-blue-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue bg-white"
                        />
                        {assocSearching && <p className="text-xs text-gray-400">Buscando…</p>}
                        {assocResults.length > 0 && (
                          <div className="bg-white rounded-lg border border-gray-200 divide-y divide-gray-100 max-h-48 overflow-y-auto">
                            {assocResults.map(c => (
                              <button key={c.id} onClick={() => handleAssociarCliente(q.id, c.id)}
                                className="w-full text-left px-3 py-2 hover:bg-blue-50 transition-colors text-sm">
                                <p className="font-medium text-gray-900 truncate">{c.nome}{c.empresa ? ` — ${c.empresa}` : ''}</p>
                                <p className="text-xs text-gray-400 truncate">{c.cnpj || c.telefone || c.email || '—'}</p>
                              </button>
                            ))}
                          </div>
                        )}
                        <button onClick={() => { setAssociatingId(null); setAssocSearch(''); setAssocResults([]) }} className="text-xs text-gray-400 hover:underline">
                          Cancelar
                        </button>
                      </div>
                    )}

                    {/* Validade da cotação */}
                    {q.valid_until && (
                      <div className={`px-5 py-2 flex items-center justify-between gap-3 text-xs border-t border-gray-100 ${
                        new Date(q.valid_until) < new Date() ? 'bg-amber-50 text-amber-800' : 'bg-gray-50/40 text-gray-500'
                      }`}>
                        <span>
                          📅 Válida até <strong>{fmtLocalDate(q.valid_until)}</strong>
                          {new Date(q.valid_until) < new Date() && ' — vencida'}
                          {q.price_locked && ' · preço travado'}
                        </span>
                        {new Date(q.valid_until) < new Date() && (
                          <div className="flex items-center gap-1.5 shrink-0">
                            {!isUnificada(q) && <button
                              onClick={e => { e.stopPropagation(); handleRequote(q.id, true) }}
                              disabled={requotingId === q.id}
                              title="Reprecificar pela lista vigente e renovar validade"
                              className="text-xs font-semibold px-3 py-1 rounded-lg bg-green-100 hover:bg-green-200 text-green-700 disabled:opacity-50"
                            >
                              {requotingId === q.id ? '...' : 'Atualizar p/ preço atual'}
                            </button>}
                            <button
                              onClick={e => { e.stopPropagation(); handleRequote(q.id, false) }}
                              disabled={requotingId === q.id}
                              title="Só renovar a validade, mantendo o preço atual"
                              className="text-xs font-semibold px-3 py-1 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-600 disabled:opacity-50"
                            >
                              Renovar validade
                            </button>
                            <button
                              onClick={e => { e.stopPropagation(); handleTogglePriceLock(q.id, !q.price_locked) }}
                              className={`text-xs font-semibold px-3 py-1 rounded-lg ${
                                q.price_locked
                                  ? 'bg-gray-200 hover:bg-gray-300 text-gray-700'
                                  : 'bg-blue-100 hover:bg-blue-200 text-blue-700'
                              }`}
                            >
                              {q.price_locked ? 'Destravar preço' : 'Honrar preço antigo'}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Desconto pendente */}
                    {q.status === 'aguardando_desconto' && (
                      <div className="px-5 pb-4 pt-3 bg-yellow-50 border-t border-yellow-100 space-y-3">
                        <p className="text-xs text-yellow-800">
                          <strong>Motivo do desconto:</strong> {q.desconto_motivo || '—'}
                        </p>
                        {approvingId === q.id ? renderApprovePanel(q) : rejectingId === q.id ? (
                          <div className="space-y-2">
                            <textarea value={rejectMsg} onChange={e => setRejectMsg(e.target.value)}
                              rows={2} placeholder="Motivo da recusa (opcional)"
                              className="w-full text-xs border border-gray-300 rounded-lg px-3 py-2 resize-none" />
                            {rejectError && <p className="text-xs text-red-600 font-medium">{rejectError}</p>}
                            <div className="flex gap-2">
                              <button onClick={() => handleReject(q.id)} disabled={rejectSending}
                                className="bg-red-600 hover:bg-red-700 text-white text-xs font-semibold px-4 py-2 rounded-lg flex items-center gap-1 disabled:opacity-50">
                                <X size={12} /> {rejectSending ? 'Recusando…' : 'Confirmar recusa'}
                              </button>
                              <button onClick={() => { setRejectingId(null); setRejectError('') }} className="text-xs text-gray-500 px-3 py-2 rounded-lg hover:bg-gray-100">Cancelar</button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex gap-2">
                            <button onClick={() => { setApprovingId(q.id); setRejectingId(null); setApproveDiscount(String(q.desconto_pct ?? '')); setApproveMsg('') }}
                              className="bg-green-100 hover:bg-green-200 text-green-700 text-xs font-semibold px-3 py-2 rounded-lg flex items-center gap-1">
                              <BadgePercent size={12} /> Aprovar desconto
                            </button>
                            <button onClick={() => { setRejectingId(q.id); setApprovingId(null); setRejectMsg('') }}
                              className="bg-red-100 hover:bg-red-200 text-red-600 text-xs font-semibold px-3 py-2 rounded-lg flex items-center gap-1">
                              <X size={12} /> Recusar
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Ajustar o desconto de cotação aberta (inclusive já aprovada) */}
                    {!isUnificada(q) && !['aguardando_desconto', 'fechado', 'faturado', 'em_transporte', 'implantado', 'perdida'].includes(q.status) && (
                      <div className="px-5 py-3 border-t border-gray-100">
                        {approvingId === q.id ? renderApprovePanel(q) : (
                          <button
                            onClick={() => { setApprovingId(q.id); setRejectingId(null); setApproveDiscount(String(q.desconto_pct ?? '')); setApproveMsg('') }}
                            className="text-xs font-semibold text-green-700 bg-green-50 hover:bg-green-100 border border-green-200 px-3 py-1.5 rounded-lg flex items-center gap-1"
                          >
                            <BadgePercent size={12} /> Alterar desconto (atual: {Number(q.desconto_pct || 0).toLocaleString('pt-BR')}%)
                          </button>
                        )}
                      </div>
                    )}

                    {/* Kit Fechado → Pedido Implantando */}
                    {q.status === 'fechado' && (
                      <div className="px-5 pb-4 pt-3 bg-orange-50 border-t border-orange-100">
                        <p className="text-xs text-orange-800 mb-2 font-semibold">📦 Kit fechado pelo cliente.</p>
                        {confirmingImplantId === q.id ? (
                          <div className="flex gap-2 items-center">
                            <span className="text-xs text-gray-700">Marcar como implantando?</span>
                            <button onClick={() => handleConfirmImplantacao(q.id, 'implantado')}
                              className="bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold px-4 py-2 rounded-lg flex items-center gap-1">
                              <Check size={12} /> Confirmar
                            </button>
                            <button onClick={() => setConfirmingImplantId(null)} className="text-xs text-gray-400 px-2 py-2">Cancelar</button>
                          </div>
                        ) : (
                          <button onClick={() => setConfirmingImplantId(q.id)}
                            className="bg-indigo-100 hover:bg-indigo-200 text-indigo-700 text-xs font-semibold px-3 py-2 rounded-lg flex items-center gap-1">
                            🔧 Marcar Pedido Implantando
                          </button>
                        )}
                      </div>
                    )}

                    {/* Pedido Implantando → Pedido Faturado */}
                    {q.status === 'implantado' && (
                      <div className="px-5 pb-4 pt-3 bg-indigo-50 border-t border-indigo-100">
                        <p className="text-xs text-indigo-800 mb-2 font-semibold">🔧 Pedido implantando.</p>
                        {confirmingImplantId === q.id ? (
                          <div className="flex gap-2 items-center">
                            <span className="text-xs text-gray-700">Marcar como faturado?</span>
                            <button onClick={() => handleConfirmImplantacao(q.id, 'faturado')}
                              className="bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold px-4 py-2 rounded-lg flex items-center gap-1">
                              <Check size={12} /> Confirmar
                            </button>
                            <button onClick={() => setConfirmingImplantId(null)} className="text-xs text-gray-400 px-2 py-2">Cancelar</button>
                          </div>
                        ) : (
                          <button onClick={() => setConfirmingImplantId(q.id)}
                            className="bg-sky-100 hover:bg-sky-200 text-sky-700 text-xs font-semibold px-3 py-2 rounded-lg flex items-center gap-1">
                            🧾 Marcar como Faturado
                          </button>
                        )}
                      </div>
                    )}

                    {/* Pedido Faturado → Em Transporte */}
                    {q.status === 'faturado' && (
                      <div className="px-5 pb-4 pt-3 bg-sky-50 border-t border-sky-100">
                        <p className="text-xs text-sky-800 mb-2 font-semibold">🧾 Pedido faturado.</p>
                        {confirmingImplantId === q.id ? (
                          <div className="flex gap-2 items-center">
                            <span className="text-xs text-gray-700">Marcar como em transporte?</span>
                            <button onClick={() => handleConfirmImplantacao(q.id, 'em_transporte')}
                              className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold px-4 py-2 rounded-lg flex items-center gap-1">
                              <Check size={12} /> Confirmar
                            </button>
                            <button onClick={() => setConfirmingImplantId(null)} className="text-xs text-gray-400 px-2 py-2">Cancelar</button>
                          </div>
                        ) : (
                          <button onClick={() => setConfirmingImplantId(q.id)}
                            className="bg-emerald-100 hover:bg-emerald-200 text-emerald-700 text-xs font-semibold px-3 py-2 rounded-lg flex items-center gap-1">
                            🚛 Marcar em Transporte
                          </button>
                        )}
                      </div>
                    )}

                    {q.status === 'em_transporte' && (
                      <div className="px-5 py-3 border-t border-emerald-100 bg-emerald-50 text-xs text-emerald-800 font-semibold flex items-center gap-1.5">
                        <CheckCircle2 size={13} /> Em transporte — pedido concluído.
                        {kd.ov_numero && <span className="font-mono ml-1">OV: {kd.ov_numero}</span>}
                      </div>
                    )}

                    {q.desconto_resposta && q.status !== 'aguardando_desconto' && (
                      <div className={`px-5 py-3 border-t text-xs ${q.status === 'aprovada' ? 'bg-green-50 border-green-100 text-green-800' : 'bg-gray-50 border-gray-100 text-gray-600'}`}>
                        <strong>Resposta ao cliente:</strong> {q.desconto_resposta}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
  }

  // ── Card de kit aguardando implantação ──
  const ImplantCard = ({ q }) => {
    const [confirming, setConfirming] = useState(false)
    const [confirmingPerdida, setConfirmingPerdida] = useState(false)
    const [motivoPerda, setMotivoPerda] = useState('')
    const [busy, setBusy] = useState(false)
    const kd = q.data || {}

    const doImplantar = async () => {
      setBusy(true)
      const error = await updateQuote(q.id, { status: 'implantado' })
      setBusy(false)
      if (error) {
        console.error('[doImplantar]', error)
        flashActionError(`Erro ao confirmar implantação: ${error.message || 'tente novamente.'}`)
        return
      }
      setConfirming(false)
    }

    const doPerdida = async () => {
      if (!motivoPerda) return
      setBusy(true)
      const error = await updateQuote(q.id, { status: 'perdida', motivo_perda: motivoPerda })
      setBusy(false)
      if (error) {
        console.error('[doPerdida]', error)
        flashActionError(`Erro ao marcar como perdida: ${error.message || 'tente novamente.'}`)
        return
      }
      setConfirmingPerdida(false)
    }

    return (
      <div className="bg-white rounded-2xl border-2 border-orange-200 shadow-sm p-5 space-y-4">
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              {kd.numero_orcamento && (
                <span className="text-xs font-mono font-bold text-weg-blue bg-weg-blue/10 px-2 py-0.5 rounded-full">
                  {kd.numero_orcamento}{(kd.revisao || 0) > 0 ? ` · Rev.${kd.revisao}` : ''}
                </span>
              )}
              <span className="text-xs bg-orange-100 text-orange-700 font-semibold px-2 py-0.5 rounded-full flex items-center gap-1">
                <Package size={10} /> Aguard. Implantação
              </span>
            </div>
            <p className="font-bold text-gray-900 mt-1">{q.nome_projeto || `Kit ${q.kwp} kWp`}</p>
          </div>
          <div className="text-right shrink-0">
            <p className="font-bold text-lg text-gray-900">{fmt(q.total_final)}</p>
            <p className="text-xs text-gray-400">{q.kwp} kWp</p>
          </div>
        </div>

        {/* Client info */}
        <div className="bg-gray-50 rounded-xl p-3 text-xs text-gray-600 space-y-1.5">
          <div className="flex items-center gap-2">
            <Users size={12} className="text-gray-400 shrink-0" />
            <span className="font-semibold">{q.profiles?.nome || '—'}</span>
            {q.profiles?.empresa && <span className="text-gray-400">— {q.profiles.empresa}</span>}
          </div>
          {q.profiles?.telefone && (
            <div className="flex items-center gap-2">
              <Phone size={12} className="text-gray-400 shrink-0" />
              <span>{q.profiles.telefone}</span>
            </div>
          )}
          {q.profiles?.cnpj && (
            <div className="flex items-center gap-2">
              <FileText size={12} className="text-gray-400 shrink-0" />
              <span className="font-mono">{q.profiles.cnpj}</span>
            </div>
          )}
          <div className="flex items-center gap-2">
            <CalendarDays size={12} className="text-gray-400 shrink-0" />
            <span>Fechado em {new Date(q.created_at).toLocaleDateString('pt-BR')}</span>
          </div>
          {q.frete_nome && (
            <div className="flex items-center gap-2">
              <Truck size={12} className="text-gray-400 shrink-0" />
              <span className="truncate">{q.frete_nome}</span>
            </div>
          )}
        </div>

        {/* Kit items summary */}
        {kd.panel && (
          <div className="text-xs text-gray-500 space-y-0.5 border-t border-gray-100 pt-3">
            <p>☀️ <strong>{kd.panelQty}×</strong> {kd.panel.modelo || kd.panel.nome}</p>
            {kd.inverter && <p>⚡ <strong>{kd.inverterQty || 1}×</strong> {kd.inverter.modelo || kd.inverter.nome}</p>}
            {Array.isArray(kd.inverters) && kd.inverters.map((i, idx) => (
              <p key={idx}>⚡ <strong>{i.qty}×</strong> {i.inverter?.modelo || i.inverter?.nome}</p>
            ))}
          </div>
        )}

        {/* Actions */}
        {confirming ? (
          <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-sm">
            <p className="font-semibold text-emerald-800 mb-2">Confirmar implantação do kit?</p>
            <div className="flex gap-2">
              <button onClick={doImplantar} disabled={busy}
                className="flex-1 bg-emerald-500 hover:bg-emerald-600 text-white font-semibold py-2 rounded-lg text-xs flex items-center justify-center gap-1 disabled:opacity-60">
                {busy ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> : <><CheckCircle2 size={14} /> Sim, confirmar</>}
              </button>
              <button onClick={() => setConfirming(false)} className="px-4 py-2 border border-gray-200 text-gray-500 font-semibold rounded-lg text-xs hover:bg-gray-50">Cancelar</button>
            </div>
          </div>
        ) : confirmingPerdida ? (
          <div className="bg-red-50 border border-red-200 rounded-xl p-3 text-sm space-y-2">
            <p className="font-semibold text-red-700">Marcar como proposta perdida?</p>
            <select
              value={motivoPerda}
              onChange={e => setMotivoPerda(e.target.value)}
              className="w-full border border-red-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-red-300"
            >
              <option value="">Motivo da perda…</option>
              {MOTIVOS_PERDA.map(m => (
                <option key={m.value} value={m.value}>{m.label}</option>
              ))}
            </select>
            <div className="flex gap-2">
              <button onClick={doPerdida} disabled={busy || !motivoPerda}
                className="flex-1 bg-red-500 hover:bg-red-600 text-white font-semibold py-2 rounded-lg text-xs flex items-center justify-center gap-1 disabled:opacity-60">
                {busy ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> : <><XCircle size={14} /> Sim, marcar perdida</>}
              </button>
              <button onClick={() => { setConfirmingPerdida(false); setMotivoPerda('') }} className="px-4 py-2 border border-gray-200 text-gray-500 font-semibold rounded-lg text-xs hover:bg-gray-50">Cancelar</button>
            </div>
          </div>
        ) : (
          <div className="flex gap-2">
            <button onClick={() => setConfirming(true)}
              className="flex-1 bg-emerald-500 hover:bg-emerald-600 text-white font-bold py-3 rounded-xl text-sm flex items-center justify-center gap-2">
              <CheckCircle2 size={16} /> Confirmar implantação
            </button>
            <button onClick={() => setConfirmingPerdida(true)}
              className="px-4 py-3 border-2 border-red-200 bg-red-50 hover:bg-red-100 text-red-600 font-semibold rounded-xl text-sm flex items-center justify-center gap-1">
              <XCircle size={15} />
            </button>
          </div>
        )}
      </div>
    )
  }

  const STATUS_BORDER = {
    rascunho: 'border-l-gray-300', enviada: 'border-l-blue-400',
    em_analise: 'border-l-blue-400', aguardando_desconto: 'border-l-yellow-400',
    aprovada: 'border-l-green-400', recusada: 'border-l-red-400',
    fechado: 'border-l-orange-400', faturado: 'border-l-sky-400',
    em_transporte: 'border-l-violet-400', implantado: 'border-l-emerald-400',
    perdida: 'border-l-red-300',
  }

  const STATUS_PILLS = [
    { value: 'all',                 label: 'Todas',           count: quotes.length },
    { value: 'feitas_pelo_adm',     label: '🛠️ Feitas pelo ADM', count: quotes.filter(q => q.data?.criadoPorAdmin).length },
    { value: 'rascunho',            label: 'Rascunho',        count: quotes.filter(q => q.status === 'rascunho').length },
    { value: 'em_analise',          label: 'Em análise',      count: quotes.filter(q => ['em_analise','enviada'].includes(q.status)).length },
    { value: 'aguardando_desconto', label: 'Desc. pendente',  count: pendingDiscount.length },
    { value: 'aprovada',            label: 'Aprovada',        count: quotes.filter(q => q.status === 'aprovada').length },
    { value: 'fechado',             label: 'Pedido',          count: quotes.filter(q => q.status === 'fechado').length },
    { value: 'faturado',            label: 'Faturado',        count: quotes.filter(q => q.status === 'faturado').length },
    { value: 'em_transporte',       label: 'Em Transporte',   count: quotes.filter(q => q.status === 'em_transporte').length },
    { value: 'implantado',          label: 'Implantado',      count: quotes.filter(q => q.status === 'implantado').length },
    { value: 'perdida',             label: 'Perdida',         count: quotes.filter(q => q.status === 'perdida').length },
  ]

  const fmtDt = d => d ? new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
  const r2 = v => Number(Math.round(Number(String(+v) + 'e2')) + 'e-2')

  return (
    <>
    {/* ── Proposta (layout de design/): imprimir ou PDF pro WhatsApp ── */}
    {printingQuote && (
      <ProposalOutput
        proposal={proposalFromQuote(printingQuote, { tableInfo, condicoes })}
        mode="print"
        onClose={() => setPrintingQuote(null)}
      />
    )}
    {sharingQuote && (
      <ProposalOutput
        proposal={proposalFromQuote(sharingQuote, { tableInfo, condicoes })}
        mode="share"
        phone={sharingQuote.profiles?.telefone}
        nome={(sharingQuote.data?.clienteCadastrado === false ? sharingQuote.data?.clienteNome : sharingQuote.profiles?.nome) || ''}
        link={sharingQuote.data?.clienteCadastrado === false ? '' : `${window.location.origin}${pathForPage('cotacoes', sharingQuote.id)}`}
        onClose={() => setSharingQuote(null)}
      />
    )}
    {showUnifyModal && (
      <UnifiedProposalModal
        quotes={selectedQuotes}
        condicoes={condicoes}
        tableInfo={tableInfo}
        onClose={() => setShowUnifyModal(false)}
        onSaved={() => { fetchQuotes(true); exitUnifyMode() }}
      />
    )}
    {listaModalQuote && listaInfo && (
      <ListaNovaModal
        quote={listaModalQuote}
        info={listaInfo}
        isAdmin
        onConfirm={() => handleRequoteComRevisao(listaModalQuote)}
        onClose={() => setListaModalQuote(null)}
      />
    )}
    {showCompareModal && (
      <QuotesCompareModal quotes={selectedQuotes} onClose={() => setShowCompareModal(false)} />
    )}
    {revisingQuote && revisingSuccessData && createPortal(
      <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-[10000] flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-8 flex flex-col items-center text-center gap-4">
          <div className="w-20 h-20 rounded-full bg-green-100 flex items-center justify-center">
            <CheckCircle2 size={40} className="text-green-500" />
          </div>
          <div>
            <h3 className="text-xl font-bold text-gray-900 mb-0.5">Revisão salva!</h3>
            <p className="text-xs text-gray-400">
              {revisingQuote.data?.numero_orcamento ? `EFF-${revisingQuote.data.numero_orcamento}` : revisingQuote.id} · revisão {revisingSuccessData.revisao}
            </p>
          </div>
          <p className="text-xs text-gray-400">Fechando em <strong>{revisingCountdown}s</strong>…</p>
          <button
            onClick={() => { setRevisingSuccessData(null); setRevisingQuote(null) }}
            className="text-sm text-weg-blue hover:underline font-semibold"
          >
            Fechar agora
          </button>
        </div>
      </div>,
      document.body
    )}
    {compareRevs && (
      <RevisionCompareModal revA={compareRevs.a} revB={compareRevs.b} onClose={() => setCompareRevs(null)} />
    )}
    {revisingQuote && !revisingSuccessData && createPortal(
      <div className="fixed inset-0 bg-black/50 z-[10000] flex items-center justify-center p-4 overflow-y-auto" onClick={() => !revisingSaving && setRevisingQuote(null)}>
        <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl my-8" onClick={e => e.stopPropagation()}>
          <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
            <div>
              <h3 className="font-bold text-gray-900">Revisar cotação interna</h3>
              <p className="text-xs text-gray-400">{revisingQuote.data?.numero_orcamento ? `EFF-${revisingQuote.data.numero_orcamento}` : revisingQuote.id}</p>
            </div>
            <button onClick={() => !revisingSaving && setRevisingQuote(null)} className="p-2 rounded-lg hover:bg-gray-100 text-gray-400">
              <X size={18} />
            </button>
          </div>
          <div className="p-6">
            <InlineEditor
              quote={revisingQuote}
              onApply={handleApplyRevisao}
              onCancel={() => setRevisingQuote(null)}
              saving={revisingSaving}
              error={revisingError}
            />
          </div>
        </div>
      </div>,
      document.body
    )}
    <div className="space-y-4">

      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-center gap-2 text-red-700 text-sm">
          <AlertTriangle size={16} /> {actionError}
        </div>
      )}
      {/* ── Toolbar ── */}
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2 mr-auto">
          <LayoutList size={20} className="text-weg-blue" /> Cotações
          <span className="text-sm font-normal text-gray-400">({filtered.length}/{quotes.length})</span>
        </h3>
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input type="text" value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Buscar CNPJ, nome, empresa ou cotação…"
            className="pl-8 pr-8 py-2 text-sm border border-gray-200 rounded-xl w-72 focus:outline-none focus:border-weg-blue bg-white" />
          {search && (
            <button onClick={() => setSearch('')} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
              <X size={13} />
            </button>
          )}
        </div>
        <button onClick={fetchQuotes} className="p-2 rounded-xl text-gray-400 hover:text-weg-blue hover:bg-gray-100 transition-colors" title="Atualizar">
          <RefreshCw size={15} />
        </button>
      </div>

      {/* ── Filtros por status (pills) ── */}
      <div className="flex gap-2 overflow-x-auto pb-1 scrollbar-none">
        {STATUS_PILLS.map(p => (
          <button key={p.value} onClick={() => setFilter(p.value)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap border transition-colors ${
              filter === p.value
                ? 'bg-weg-blue text-white border-weg-blue'
                : 'bg-white text-gray-500 border-gray-200 hover:border-weg-blue/50 hover:text-weg-blue'
            }`}>
            {p.label}
            {p.count > 0 && (
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                filter === p.value ? 'bg-white/30 text-white' : 'bg-gray-100 text-gray-500'
              } ${p.value === 'aguardando_desconto' && filter !== p.value ? '!bg-yellow-100 !text-yellow-700' : ''}`}>
                {p.count}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Banner desconto pendente */}
      {pendingDiscount.length > 0 && filter !== 'aguardando_desconto' && (
        <div onClick={() => setFilter('aguardando_desconto')}
          className="bg-yellow-50 border border-yellow-200 rounded-xl p-3 flex items-center gap-2 text-sm text-yellow-800 cursor-pointer hover:bg-yellow-100">
          <BadgePercent size={16} />
          <span><strong>{pendingDiscount.length}</strong> solicitaç{pendingDiscount.length > 1 ? 'ões' : 'ão'} de desconto aguardando resposta</span>
          <span className="ml-auto text-yellow-600 underline text-xs">Ver →</span>
        </div>
      )}

      {/* ── Toggle Cards / Lista / Funil ── */}
      <div className="flex justify-end">
        <div className="flex gap-0.5 bg-gray-100 p-1 rounded-xl">
          <button onClick={() => setViewMode('cards')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${viewMode === 'cards' ? 'bg-white text-weg-blue shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}>
            <LayoutGrid size={13} /> Cards
          </button>
          <button onClick={() => setViewMode('table')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${viewMode === 'table' ? 'bg-white text-weg-blue shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}>
            <List size={13} /> Lista
          </button>
          <button onClick={() => setViewMode('clientes')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${viewMode === 'clientes' ? 'bg-white text-weg-blue shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}>
            <Building2 size={13} /> Por cliente
          </button>
          <button onClick={() => setViewMode('funil')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${viewMode === 'funil' ? 'bg-white text-weg-blue shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}>
            <LayoutDashboard size={13} /> Funil
          </button>
        </div>
      </div>

      {/* ── Unificar / comparar ── */}
      {viewMode !== 'funil' && filtered.length > 0 && (
        <div className="flex items-center justify-between gap-3 px-4 py-3 mb-3 rounded-xl border border-gray-100 bg-white shadow-sm flex-wrap">
          {unifyMode ? (
            <>
              <span className="text-sm text-gray-600">
                <strong>{unifySelected.size}</strong> selecionada{unifySelected.size !== 1 ? 's' : ''} — 2 ou mais pra unificar (mesmo CNPJ), 2 ou 3 pra comparar
                {bloqueiaUnificar && (
                  <span className="block text-xs text-amber-600 font-semibold mt-0.5">
                    {unifyCheck.motivo === 'cnpj_diferente'
                      ? 'CNPJs diferentes: só dá pra unificar cotações do mesmo CNPJ (comparar continua liberado).'
                      : `Sem CNPJ do cliente: ${unifyCheck.refs.join(', ')} — só dá pra unificar cotações do mesmo CNPJ (comparar continua liberado).`}
                  </span>
                )}
              </span>
              <div className="flex gap-2 flex-wrap">
                <button
                  onClick={() => setShowCompareModal(true)}
                  disabled={unifySelected.size < 2 || unifySelected.size > 3}
                  title={unifySelected.size > 3 ? 'Comparar funciona com 2 ou 3 cotações' : undefined}
                  className="flex items-center gap-1.5 text-xs font-semibold text-weg-blue border border-weg-blue/30 bg-white hover:bg-weg-blue/10 px-3 py-1.5 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <GitCompare size={13} /> Comparar lado a lado
                </button>
                <button
                  onClick={() => setShowUnifyModal(true)}
                  disabled={unifySelected.size < 2 || bloqueiaUnificar}
                  title={bloqueiaUnificar ? 'Só cotações do mesmo CNPJ podem ser unificadas' : undefined}
                  className="flex items-center gap-1.5 text-xs font-semibold text-white bg-weg-blue hover:bg-weg-blue/90 px-3 py-1.5 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Layers size={13} /> Unificar selecionadas
                </button>
                <button onClick={exitUnifyMode} className="text-xs font-semibold text-gray-500 hover:bg-gray-100 px-3 py-1.5 rounded-lg">
                  Cancelar
                </button>
              </div>
            </>
          ) : (
            <button
              onClick={() => setUnifyMode(true)}
              className="flex items-center gap-1.5 text-xs font-semibold text-weg-blue hover:bg-weg-blue/10 px-3 py-1.5 rounded-lg"
            >
              <Layers size={13} /> Unificar ou comparar cotações
            </button>
          )}
        </div>
      )}

      {/* ── Cotações ── */}
      {filtered.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-100 shadow-sm py-16 text-center">
          <FileText size={40} className="text-gray-200 mx-auto mb-3" />
          <p className="text-gray-400 text-sm">Nenhuma cotação encontrada.</p>
          {search && <button onClick={() => setSearch('')} className="mt-2 text-xs text-weg-blue underline">Limpar busca</button>}
        </div>
      ) : viewMode === 'funil' ? (
        /* ── FUNIL (KANBAN) VIEW — drag & drop ── */
        <div className="-mx-1 overflow-x-auto pb-4 pt-1 select-none">
          <div className="flex gap-3 px-1 min-w-max items-start">
            {FUNIL_COLUMNS.map(col => {
              const colQuotes  = funilQuotes.filter(q => col.keys.includes(q.status))
              const colTotal   = colQuotes.reduce((s, q) => s + (q.total_final || 0), 0)
              const isOver     = dragOverCol === col.key
              const isDragging = draggingId !== null

              const handleDragOver = e => {
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                if (dragOverCol !== col.key) setDragOverCol(col.key)
              }
              const handleDrop = async e => {
                e.preventDefault()
                const id = e.dataTransfer.getData('quoteId')
                setDragOverCol(null)
                setDraggingId(null)
                if (!id) return
                const q = quotes.find(x => x.id === id)
                if (!q || col.keys.includes(q.status)) return
                if (col.key === 'implantado') {
                  setDragConfirm({ quoteId: id, targetStatus: 'implantado', field: 'ov_numero', label: 'OV', placeholder: 'Ex: OV-2026-001', question: 'Mover para Pedido Implantando' })
                  setDragInputValue('')
                  return
                }
                if (col.key === 'faturado') {
                  setDragConfirm({ quoteId: id, targetStatus: 'faturado', field: 'nf_numero', label: 'NF', placeholder: 'Ex: NF-2026-001', question: 'Mover para Pedido Faturado' })
                  setDragInputValue('')
                  return
                }
                await updateQuote(id, { status: col.key })
              }

              return (
                <div key={col.key}
                  className="w-[220px] shrink-0 flex flex-col"
                  onDragOver={handleDragOver}
                  onDragEnter={e => { e.preventDefault(); setDragOverCol(col.key) }}
                  onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOverCol(null) }}
                  onDrop={handleDrop}
                >
                  {/* Column header */}
                  <div className="mb-2 px-1">
                    <div className="h-1 rounded-full mb-2 transition-all" style={{ backgroundColor: col.color, opacity: isOver ? 1 : 0.6 }} />
                    <p className="text-[11px] font-bold text-gray-600 uppercase tracking-wide truncate leading-tight">{col.label}</p>
                    <p className="text-[10px] text-gray-400 mt-0.5">
                      {colQuotes.length} negócio{colQuotes.length !== 1 ? 's' : ''} · {fmt(colTotal)}
                    </p>
                  </div>

                  {/* Drop zone */}
                  <div className={`flex flex-col gap-2 min-h-[80px] rounded-xl transition-all p-1.5 -m-1.5 ${
                    isOver && isDragging ? 'bg-blue-50/60 ring-2 ring-weg-blue/30 ring-dashed' : ''
                  }`}>
                    {/* Drop hint */}
                    {isOver && isDragging && (
                      <div className="border-2 border-dashed border-weg-blue/40 rounded-xl py-3 text-center animate-pulse">
                        <p className="text-[11px] text-weg-blue font-semibold">Soltar aqui → {col.label}</p>
                      </div>
                    )}

                    {/* Cards */}
                    <div className="space-y-2 max-h-[calc(100vh-400px)] overflow-y-auto pr-0.5">
                      {colQuotes.map(q => {
                        const kd      = q.data || {}
                        const rev     = kd.revisao || 0
                        const isDraggingThis = draggingId === q.id
                        return (
                          <div key={q.id}
                            draggable
                            onDragStart={e => {
                              e.dataTransfer.setData('quoteId', q.id)
                              e.dataTransfer.effectAllowed = 'move'
                              setDraggingId(q.id)
                            }}
                            onDragEnd={() => { setDraggingId(null); setDragOverCol(null) }}
                            onClick={() => setExpandedId(expandedId === q.id ? null : q.id)}
                            className={`bg-white rounded-xl border shadow-sm p-3 cursor-grab active:cursor-grabbing hover:shadow-md transition-all group ${
                              isDraggingThis
                                ? 'opacity-40 border-weg-blue scale-95'
                                : 'border-gray-100 hover:border-gray-200'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-1 mb-1.5">
                              <span className="font-mono font-bold text-[11px] text-weg-blue leading-tight">
                                {kd.numero_orcamento || q.id.slice(0, 8).toUpperCase()}
                              </span>
                              {rev > 0 && (
                                <span className="text-[9px] font-bold text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded-full shrink-0 leading-tight">Rev.{rev}</span>
                              )}
                            </div>
                            <p className="font-semibold text-gray-800 text-[12px] leading-snug line-clamp-2">
                              {q.profiles?.nome || kd.clienteNome || '—'}
                            </p>
                            {q.profiles?.empresa && (
                              <p className="text-[10px] text-gray-400 mt-0.5 truncate">{q.profiles.empresa}</p>
                            )}
                            <div className="mt-2 pt-2 border-t border-gray-50 flex items-center justify-between">
                              <span className="text-[10px] text-gray-400">{fmtDt(q.created_at).split(',')[0]}</span>
                              <span className="font-bold text-gray-900 text-[12px]">{fmt(q.total_final)}</span>
                            </div>
                            <div className="mt-1.5 flex justify-end gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                              <button onClick={e => { e.stopPropagation(); setPrintingQuote(q) }}
                                title="Baixar proposta"
                                className="p-1 rounded-lg text-gray-400 hover:text-weg-blue hover:bg-blue-50">
                                <Download size={11} />
                              </button>
                            </div>
                          </div>
                        )
                      })}

                      {/* Empty column placeholder */}
                      {colQuotes.length === 0 && !(isOver && isDragging) && (
                        <div className="border-2 border-dashed border-gray-100 rounded-xl py-6 text-center">
                          <p className="text-[11px] text-gray-300">
                            {isDragging ? 'Soltar aqui' : 'Nenhuma cotação'}
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ) : viewMode === 'table' ? (
        /* ── TABLE VIEW ── */
        <div className="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-gray-100 bg-blue-50/40">
                  {unifyMode && <th className="px-3 py-3 w-10" />}
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Data</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Cotação</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Cliente / Empresa</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide hidden md:table-cell">kWp</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Status</th>
                  <th className="text-right px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Total</th>
                  <th className="px-3 py-3 w-10" />
                </tr>
              </thead>
              <tbody>
                {filtered.map(q => {
                  const kd = q.data || {}
                  const dotColor = ADMIN_DOT_COLOR[q.status] || '#d1d5db'
                  return (
                    <tr key={q.id}
                      className="border-b border-gray-50 hover:bg-blue-50/20 transition-colors cursor-pointer"
                      onClick={() => unifyMode ? toggleUnifySelected(q.id) : setExpandedId(expandedId === q.id ? null : q.id)}>
                      {unifyMode && (
                        <td className="px-3 py-3">
                          <span className="text-weg-blue">
                            {unifySelected.has(q.id) ? <CheckSquare size={18} /> : <Square size={18} className="text-gray-300" />}
                          </span>
                        </td>
                      )}
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="text-sm text-gray-600">{fmtDt(q.created_at).split(', ')[0]}</span>
                        <span className="block text-xs text-gray-400">{fmtDt(q.created_at).split(', ')[1]}</span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span className="w-1.5 h-6 rounded-full shrink-0" style={{ backgroundColor: dotColor }} />
                          <div>
                            <span className="font-mono font-bold text-weg-blue text-sm">
                              {kd.numero_orcamento || q.id.slice(0, 8).toUpperCase()}
                            </span>
                            {(kd.revisao || 0) > 0 && (
                              <span className="ml-1.5 text-[10px] font-bold text-amber-600">Rev. {kd.revisao}</span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-semibold text-gray-900 text-sm truncate max-w-[200px]">
                          {q.profiles?.nome || kd.clienteNome || '—'}
                        </p>
                        {q.profiles?.empresa && (
                          <p className="text-xs text-gray-400 truncate max-w-[200px]">{q.profiles.empresa}</p>
                        )}
                      </td>
                      <td className="px-4 py-3 hidden md:table-cell">
                        <span className="text-sm font-semibold text-gray-700">{q.kwp} kWp</span>
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${STATUS_COLOR[q.status]}`}>
                          {STATUS_LABEL[q.status] || q.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right font-bold text-gray-800 text-sm whitespace-nowrap">
                        {fmt(q.total_final)}
                      </td>
                      <td className="px-3 py-3" onClick={e => e.stopPropagation()}>
                        <button onClick={() => setPrintingQuote(q)} title="Baixar proposta"
                          className="p-1.5 rounded-lg text-gray-400 hover:text-weg-blue hover:bg-blue-50">
                          <Download size={14} />
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : viewMode === 'cards' ? (
        /* ── CARDS VIEW ── */
        <div className="space-y-3">
          {filtered.map(renderQuoteCard)}
        </div>
      ) : (
        /* ── POR CLIENTE ── */
        <div className="space-y-3">
          {clientGroups.map(g => {
            const aberto = search.trim() ? true : openGroups.has(g.key)
            const selecionadasDoGrupo = g.quotes.filter(q => unifySelected.has(q.id)).length
            return (
              <div key={g.key} className="bg-white rounded-xl border border-gray-100 shadow-sm overflow-hidden">
                <div className="px-5 py-3.5 flex items-center gap-3 flex-wrap">
                  <button
                    onClick={() => toggleGroup(g.key)}
                    className="flex items-center gap-3 flex-1 min-w-[220px] text-left"
                    aria-expanded={aberto}
                  >
                    <span className="w-9 h-9 rounded-full bg-weg-blue/10 text-weg-blue flex items-center justify-center shrink-0">
                      <Building2 size={16} />
                    </span>
                    <span className="min-w-0">
                      <span className="block font-bold text-gray-900 truncate">
                        {g.nome}{g.empresa && <span className="font-normal text-gray-500"> · {g.empresa}</span>}
                      </span>
                      <span className="block text-xs text-gray-500">
                        {g.cnpj ? `CNPJ ${g.cnpj}` : (g.semCadastro ? 'Cliente sem cadastro' : 'Sem CNPJ')}
                        {' · '}{g.quotes.length} cotaç{g.quotes.length === 1 ? 'ão' : 'ões'}
                        {' · '}{Number(g.kwp).toLocaleString('pt-BR', { maximumFractionDigits: 2 })} kWp
                      </span>
                    </span>
                  </button>
                  <span className="font-bold text-gray-800 text-sm whitespace-nowrap">{fmt(g.total)}</span>
                  {unifyMode && (
                    <button
                      onClick={() => selectGroup(g)}
                      className="text-xs font-semibold text-weg-blue border border-weg-blue/30 hover:bg-weg-blue/10 px-2.5 py-1 rounded-lg whitespace-nowrap"
                    >
                      {selecionadasDoGrupo === g.quotes.length ? 'Desmarcar todas' : 'Selecionar todas'}
                    </button>
                  )}
                  <button onClick={() => toggleGroup(g.key)} className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100" aria-label={aberto ? 'Recolher' : 'Expandir'}>
                    <ChevronDown size={16} className={`transition-transform ${aberto ? 'rotate-180' : ''}`} />
                  </button>
                </div>
                {aberto && (
                  <div className="border-t border-gray-100 bg-gray-50/50 p-3 space-y-3">
                    {g.quotes.map(renderQuoteCard)}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>

    {/* Modal drag-and-drop OV / NF */}
    {dragConfirm && (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm" onClick={() => setDragConfirm(null)}>
        <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-sm mx-4 space-y-4" onClick={e => e.stopPropagation()}>
          <div>
            <p className="font-bold text-gray-900 text-base mb-0.5">{dragConfirm.question}</p>
            <p className="text-xs text-gray-400">Informe o número da {dragConfirm.label} para prosseguir</p>
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">
              Número da {dragConfirm.label} <span className="text-red-400">*</span>
            </label>
            <input
              type="text"
              autoFocus
              value={dragInputValue}
              onChange={e => setDragInputValue(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') confirmDragDrop(); if (e.key === 'Escape') setDragConfirm(null) }}
              placeholder={dragConfirm.placeholder}
              className="w-full border-2 border-gray-200 focus:border-weg-blue rounded-xl px-3 py-2.5 font-mono text-sm focus:outline-none"
            />
          </div>
          <div className="flex gap-2">
            <button
              onClick={confirmDragDrop}
              disabled={!dragInputValue.trim()}
              className="flex-1 bg-weg-blue hover:bg-weg-blue/90 text-white font-semibold py-2.5 rounded-xl text-sm flex items-center justify-center gap-1.5 disabled:opacity-40">
              <CheckCircle2 size={15} /> Confirmar
            </button>
            <button onClick={() => setDragConfirm(null)} className="px-4 py-2.5 border border-gray-200 text-gray-500 rounded-xl text-sm hover:bg-gray-50">Cancelar</button>
          </div>
        </div>
      </div>
    )}
    </>
  )
}

// ─── Notification Settings ─────────────────────────────────────────────────────
function NotificationSettings() {
  const [s, setS] = useState(() => getNotifySettings())
  const [showWaKey, setShowWaKey] = useState(false)
  const [testStatus, setTestStatus] = useState({})
  const [saved, setSaved] = useState(false)

  // Busca a versão compartilhada (Supabase) — cobre o caso de abrir de outro dispositivo
  useEffect(() => {
    getRemoteNotifySettings().then(remote => {
      if (remote && Object.keys(remote).length > 0) setS(remote)
    })
  }, [])

  const set = (key) => (e) => setS(prev => ({ ...prev, [key]: e.target.value }))

  const saveAll = () => {
    saveNotifySettings(s)
    setSaved(true)
    setTimeout(() => setSaved(false), 2000)
  }

  const testWa = async () => {
    setTestStatus(t => ({ ...t, wa: 'sending' }))
    const ok = await sendWhatsApp(s.adminPhone, s.adminWaKey, '✅ Teste — Ernaniff Solar. Notificações funcionando!')
    setTestStatus(t => ({ ...t, wa: ok ? 'ok' : 'error' }))
  }

  const [waAkgError, setWaAkgError] = useState('')

  // Testa via Edge Function (server-to-server) em vez de bater direto no
  // gateway do navegador — o WA-AKG não manda header de CORS pra chamadas de
  // browser, então uma chamada direta sempre falharia mesmo com tudo certo.
  const testWaAkg = async () => {
    setTestStatus(t => ({ ...t, waAkg: 'sending' }))
    setWaAkgError('')
    try {
      const { data, error } = await supabase.functions.invoke('send-notification', {
        body: { event: 'testWaAkg', payload: {
          baseUrl: s.waAkgBaseUrl, apiKey: s.waAkgApiKey, sessionId: s.waAkgSessionId, phone: s.adminPhone,
        } },
      })
      if (error || data?.error) {
        setWaAkgError(data?.error || error?.message || 'erro desconhecido')
        setTestStatus(t => ({ ...t, waAkg: 'error' }))
      } else {
        setTestStatus(t => ({ ...t, waAkg: 'ok' }))
      }
    } catch (e) {
      setWaAkgError(e?.message || 'erro desconhecido')
      setTestStatus(t => ({ ...t, waAkg: 'error' }))
    }
  }

  const testEmail = async () => {
    setTestStatus(t => ({ ...t, email: 'sending' }))
    const ok = await sendEmail({
      serviceId: s.emailServiceId, templateId: s.emailTemplateId,
      publicKey: s.emailPublicKey, toEmail: s.adminEmail,
      subject: 'Teste — Ernaniff Solar',
      message: '✅ Notificações por email funcionando! Ernaniff Solar.',
    })
    setTestStatus(t => ({ ...t, email: ok ? 'ok' : 'error' }))
  }

  const statusIcon = (key) => {
    if (testStatus[key] === 'sending') return <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin inline-block" />
    if (testStatus[key] === 'ok') return <CheckCircle2 size={14} className="text-green-500 inline" />
    if (testStatus[key] === 'error') return <XCircle size={14} className="text-red-500 inline" />
    return null
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2">
        <Bell size={20} className="text-weg-blue" /> Configurações de Notificações
      </h3>

      {/* WhatsApp */}
      <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-5 space-y-4">
        <div className="flex items-center gap-2 mb-1">
          <MessageCircle size={18} className="text-green-600" />
          <h4 className="font-semibold text-gray-800">WhatsApp</h4>
        </div>

        <div className="flex rounded-xl overflow-hidden border border-gray-200 w-fit">
          {[['callmebot', 'CallMeBot (gratuito, simples)'], ['wa_akg', 'WA-AKG (gateway próprio)']].map(([key, label]) => (
            <button key={key} onClick={() => setS(prev => ({ ...prev, waProvider: key }))}
              className={`px-3 py-2 text-xs font-semibold transition-colors ${
                (s.waProvider || 'callmebot') === key ? 'bg-weg-blue text-white' : 'bg-white text-gray-500 hover:bg-gray-50'
              }`}>
              {label}
            </button>
          ))}
        </div>

        {(s.waProvider || 'callmebot') === 'callmebot' ? (
          <>
            <div className="bg-green-50 border border-green-200 rounded-lg p-3 text-xs text-green-800 space-y-1">
              <p className="font-semibold">Como ativar em 3 passos:</p>
              <p>1. Adicione <strong>+34 611 01 16 37</strong> aos seus contatos do WhatsApp com o nome "CallMeBot".</p>
              <p>2. Envie a mensagem: <code className="bg-green-100 px-1 rounded">I allow callmebot to send me messages</code></p>
              <p>3. Você receberá seu <strong>API Key</strong> por WhatsApp. Cole abaixo.</p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">Seu número (com DDI)</label>
                <input type="tel" value={s.adminPhone || ''} onChange={set('adminPhone')}
                  placeholder="5599988230393"
                  className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue" />
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">API Key do CallMeBot</label>
                <div className="relative">
                  <input type={showWaKey ? 'text' : 'password'} value={s.adminWaKey || ''} onChange={set('adminWaKey')}
                    placeholder="Ex: 123456"
                    className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 pr-9 focus:outline-none focus:border-weg-blue" />
                  <button onClick={() => setShowWaKey(v => !v)} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400">
                    {showWaKey ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button onClick={testWa} disabled={!s.adminPhone || !s.adminWaKey || testStatus.wa === 'sending'}
                className="text-xs font-semibold bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-lg flex items-center gap-1.5 disabled:opacity-50">
                <MessageCircle size={13} /> Testar WhatsApp {statusIcon('wa')}
              </button>
              {testStatus.wa === 'ok' && <span className="text-xs text-green-600">Mensagem enviada!</span>}
              {testStatus.wa === 'error' && <span className="text-xs text-red-500">Erro — verifique número e API key.</span>}
            </div>
          </>
        ) : (
          <>
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-xs text-blue-800 space-y-1">
              <p className="font-semibold">Gateway próprio (self-hosted, WA-AKG):</p>
              <p>Manda direto pro número de qualquer cliente, sem precisar que cada um ative nada antes. Preencha os dados do seu gateway abaixo.</p>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">URL do gateway</label>
                <input type="text" value={s.waAkgBaseUrl || ''} onChange={set('waAkgBaseUrl')}
                  placeholder="https://seu-gateway.exemplo.com"
                  className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue" />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">API Key</label>
                  <div className="relative">
                    <input type={showWaKey ? 'text' : 'password'} value={s.waAkgApiKey || ''} onChange={set('waAkgApiKey')}
                      placeholder="wag_xxxxxxxxxxxx"
                      className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 pr-9 focus:outline-none focus:border-weg-blue" />
                    <button onClick={() => setShowWaKey(v => !v)} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400">
                      {showWaKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Session ID</label>
                  <input type="text" value={s.waAkgSessionId || ''} onChange={set('waAkgSessionId')}
                    placeholder="ex: n8guvb"
                    className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">Seu número (com DDI, pra teste)</label>
                <input type="tel" value={s.adminPhone || ''} onChange={set('adminPhone')}
                  placeholder="5599988230393"
                  className="w-full sm:w-1/2 text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue" />
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button onClick={testWaAkg}
                disabled={!s.waAkgBaseUrl || !s.waAkgApiKey || !s.waAkgSessionId || !s.adminPhone || testStatus.waAkg === 'sending'}
                className="text-xs font-semibold bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-lg flex items-center gap-1.5 disabled:opacity-50">
                <MessageCircle size={13} /> Testar WhatsApp {statusIcon('waAkg')}
              </button>
              {testStatus.waAkg === 'ok' && <span className="text-xs text-green-600">Mensagem enviada!</span>}
              {testStatus.waAkg === 'error' && <span className="text-xs text-red-500">Erro: {waAkgError || 'verifique URL, API key, sessão e número.'}</span>}
            </div>
          </>
        )}
      </div>

      {/* Email via EmailJS */}
      <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-5 space-y-4">
        <div className="flex items-center gap-2 mb-1">
          <Mail size={18} className="text-weg-blue" />
          <h4 className="font-semibold text-gray-800">Email (EmailJS — gratuito, 200/mês)</h4>
        </div>

        <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 text-xs text-blue-800 space-y-1">
          <p className="font-semibold">Como configurar:</p>
          <p>1. Crie conta gratuita em <strong>emailjs.com</strong></p>
          <p>2. Adicione um serviço de email (Gmail, Outlook, etc.) e anote o <strong>Service ID</strong></p>
          <p>3. Crie um template com as variáveis: <code className="bg-blue-100 px-1 rounded">{'{{to_email}}'}</code> <code className="bg-blue-100 px-1 rounded">{'{{subject}}'}</code> <code className="bg-blue-100 px-1 rounded">{'{{message}}'}</code> — anote o <strong>Template ID</strong></p>
          <p>4. Em Account → API Keys, copie sua <strong>Public Key</strong></p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Service ID</label>
            <input type="text" value={s.emailServiceId || ''} onChange={set('emailServiceId')}
              placeholder="service_xxxxxxx"
              className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Template ID</label>
            <input type="text" value={s.emailTemplateId || ''} onChange={set('emailTemplateId')}
              placeholder="template_xxxxxxx"
              className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Public Key</label>
            <input type="text" value={s.emailPublicKey || ''} onChange={set('emailPublicKey')}
              placeholder="xxxxxxxxxxxxxxxx"
              className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Seu email (para receber)</label>
            <input type="email" value={s.adminEmail || ''} onChange={set('adminEmail')}
              placeholder="seu@email.com"
              className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:border-weg-blue" />
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button onClick={testEmail}
            disabled={!s.emailServiceId || !s.emailTemplateId || !s.emailPublicKey || !s.adminEmail || testStatus.email === 'sending'}
            className="text-xs font-semibold bg-weg-blue hover:bg-blue-700 text-white px-4 py-2 rounded-lg flex items-center gap-1.5 disabled:opacity-50">
            <Mail size={13} /> Testar Email {statusIcon('email')}
          </button>
          {testStatus.email === 'ok' && <span className="text-xs text-green-600">Email enviado!</span>}
          {testStatus.email === 'error' && <span className="text-xs text-red-500">Erro — verifique as credenciais.</span>}
        </div>
      </div>

      {/* WhatsApp para clientes */}
      <div className="bg-white rounded-xl border border-gray-100 shadow-sm p-5">
        <div className="flex items-center gap-2 mb-3">
          <MessageCircle size={18} className="text-amber-500" />
          <h4 className="font-semibold text-gray-800">WhatsApp para clientes</h4>
        </div>
        {(s.waProvider || 'callmebot') === 'callmebot' ? (
          <>
            <p className="text-xs text-gray-500">
              Para que os clientes recebam notificações via WhatsApp, eles precisam ter ativado o CallMeBot e fornecido
              o API key durante o cadastro. Quando configurado, as notificações de aprovação e resposta de desconto
              são enviadas automaticamente.
            </p>
            <p className="text-xs text-gray-400 mt-2">
              💡 Oriente os clientes a ativar o CallMeBot seguindo os mesmos 3 passos acima.
            </p>
          </>
        ) : (
          <p className="text-xs text-gray-500">
            Com o WA-AKG, os clientes <strong>não precisam configurar nada</strong> — as notificações já são enviadas
            direto pro telefone cadastrado no perfil de cada um, assim que o gateway estiver ativo.
          </p>
        )}
      </div>

      {/* Salvar */}
      <div className="flex items-center gap-3">
        <button onClick={saveAll}
          className="btn-primary px-6 py-2.5 flex items-center gap-2">
          {saved ? <><CheckCircle2 size={15} /> Salvo!</> : <><Save size={15} /> Salvar configurações</>}
        </button>
        <p className="text-xs text-gray-400">As configurações ficam salvas neste dispositivo.</p>
      </div>
    </div>
  )
}

// ─── Acompanhamento de notificações ───────────────────────────────────────────
// Histórico de cada tentativa de envio (WhatsApp/Email) gravado pela Edge
// Function send-notification em notification_log — antes disso não existia
// NENHUM registro de quem recebeu o quê, nem se o envio deu certo.
const NOTIF_EVENT_LABELS = {
  clienteRegistered:  'Novo cadastro (aviso ao admin)',
  descontoSolicitado: 'Desconto solicitado',
  clienteApproved:    'Cadastro aprovado',
  descontoAprovado:   'Desconto aprovado',
  descontoRecusado:   'Desconto recusado',
  precoTravado:       'Preço travado',
  cotacaoVencida:     'Cotação vencida',
  kitStatusChanged:   'Status do pedido',
}

function NotificationLogPanel() {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [onlyFailed, setOnlyFailed] = useState(false)

  const fetchLog = async () => {
    setLoading(true)
    setError('')
    const { data, error: err } = await supabase
      .from('notification_log')
      .select('*, profiles:user_id(nome, empresa)')
      .order('created_at', { ascending: false })
      .limit(200)
    setLoading(false)
    if (err) {
      console.error('[NotificationLogPanel]', err)
      setError('Erro ao carregar o histórico de notificações: ' + (err.message || 'erro desconhecido'))
      return
    }
    setRows(data || [])
  }

  useEffect(() => { fetchLog() }, [])

  const filtered = useMemo(() => {
    let list = rows
    if (onlyFailed) list = list.filter(r => !r.success)
    if (search.trim()) {
      const q = search.toLowerCase()
      list = list.filter(r =>
        (r.cliente_nome || '').toLowerCase().includes(q) ||
        (r.profiles?.empresa || '').toLowerCase().includes(q) ||
        (r.destino || '').toLowerCase().includes(q)
      )
    }
    return list
  }, [rows, search, onlyFailed])

  const fmtDt = d => new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-5 mt-6">
      <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
        <div>
          <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2">
            <Bell size={18} className="text-weg-blue" /> Acompanhamento de notificações
          </h3>
          <p className="text-xs text-gray-400 mt-0.5">Últimas {rows.length} tentativas de envio (WhatsApp/Email) — quem recebeu e se deu certo.</p>
        </div>
        <button onClick={fetchLog} className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-weg-blue px-3 py-1.5 rounded-lg hover:bg-gray-100">
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Atualizar
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="relative flex-1 min-w-[180px]">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Buscar cliente, empresa ou contato..."
            className="w-full border border-gray-200 rounded-lg pl-8 pr-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
          />
        </div>
        <button
          onClick={() => setOnlyFailed(v => !v)}
          className={`flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors ${
            onlyFailed ? 'bg-red-50 border-red-300 text-red-700' : 'border-gray-200 text-gray-500 hover:border-red-200'
          }`}
        >
          <XCircle size={13} /> Só falhas
        </button>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3 mb-3 text-sm text-red-700 flex items-center gap-2">
          <AlertTriangle size={14} className="shrink-0" /> {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-10">
          <div className="w-6 h-6 border-4 border-weg-blue border-t-transparent rounded-full animate-spin" />
        </div>
      ) : filtered.length === 0 ? (
        <p className="text-center text-gray-400 text-sm py-10">Nenhuma notificação encontrada.</p>
      ) : (
        <div className="overflow-x-auto -mx-5 px-5">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 text-left text-xs text-gray-400 uppercase tracking-wide">
                <th className="py-2 pr-3 font-semibold">Quando</th>
                <th className="py-2 pr-3 font-semibold">Evento</th>
                <th className="py-2 pr-3 font-semibold">Cliente</th>
                <th className="py-2 pr-3 font-semibold">Para</th>
                <th className="py-2 pr-3 font-semibold">Canal</th>
                <th className="py-2 pr-3 font-semibold">Contato</th>
                <th className="py-2 pr-3 font-semibold">Status</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(r => (
                <tr key={r.id} className="border-b border-gray-50 last:border-0 hover:bg-gray-50/60">
                  <td className="py-2 pr-3 text-gray-500 whitespace-nowrap">{fmtDt(r.created_at)}</td>
                  <td className="py-2 pr-3 text-gray-700">{NOTIF_EVENT_LABELS[r.event] || r.event}</td>
                  <td className="py-2 pr-3">
                    <p className="font-medium text-gray-800">{r.cliente_nome || '—'}</p>
                    {r.profiles?.empresa && <p className="text-xs text-gray-400">{r.profiles.empresa}</p>}
                  </td>
                  <td className="py-2 pr-3 text-gray-500 capitalize">{r.recipient_type}</td>
                  <td className="py-2 pr-3 text-gray-500">
                    {r.channel === 'whatsapp'
                      ? <span className="flex items-center gap-1"><MessageCircle size={13} className="text-green-600" /> WhatsApp</span>
                      : <span className="flex items-center gap-1"><Mail size={13} className="text-blue-500" /> Email</span>}
                  </td>
                  <td className="py-2 pr-3 text-gray-500 font-mono text-xs">{r.destino || '—'}</td>
                  <td className="py-2 pr-3">
                    {r.success
                      ? <span className="inline-flex items-center gap-1 text-xs font-semibold text-green-700 bg-green-50 px-2 py-0.5 rounded-full"><CheckCircle2 size={12} /> Enviado</span>
                      : <span title={r.error || ''} className="inline-flex items-center gap-1 text-xs font-semibold text-red-700 bg-red-50 px-2 py-0.5 rounded-full cursor-help"><XCircle size={12} /> Falhou</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ─── Status da sincronização com o CRM (item 40) ───────────────────────────────
const CRM_STATUS_STYLE = {
  ok:      { label: 'Sincronizado', cls: 'text-green-700 bg-green-50', icon: CheckCircle2 },
  skipped: { label: 'Pulado',       cls: 'text-gray-500 bg-gray-100',  icon: Info },
  error:   { label: 'Falhou',       cls: 'text-red-700 bg-red-50',     icon: XCircle },
}

function CrmSyncLogPanel() {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [onlyFailed, setOnlyFailed] = useState(false)

  const fetchLog = async () => {
    setLoading(true)
    setError('')
    const { data, error: err } = await supabase
      .from('crm_sync_log')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(200)
    setLoading(false)
    if (err) {
      console.error('[CrmSyncLogPanel]', err)
      setError('Erro ao carregar o histórico de sincronização: ' + (err.message || 'erro desconhecido'))
      return
    }
    setRows(data || [])
  }

  useEffect(() => { fetchLog() }, [])

  const filtered = useMemo(() => {
    let list = rows
    if (onlyFailed) list = list.filter(r => r.status === 'error')
    if (search.trim()) {
      const q = search.toLowerCase()
      list = list.filter(r =>
        (r.cliente_nome || '').toLowerCase().includes(q) ||
        (r.numero_cotacao || '').toLowerCase().includes(q)
      )
    }
    return list
  }, [rows, search, onlyFailed])

  const fmtDt = d => new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-5 mt-6">
      <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
        <div>
          <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2">
            <RefreshCw size={18} className="text-weg-blue" /> Sincronização com o CRM
          </h3>
          <p className="text-xs text-gray-400 mt-0.5">Últimas {rows.length} tentativas de envio ao CRM — por cotação, se deu certo, foi pulada ou falhou.</p>
        </div>
        <button onClick={fetchLog} className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-weg-blue px-3 py-1.5 rounded-lg hover:bg-gray-100">
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Atualizar
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="relative flex-1 min-w-[180px]">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Buscar cliente ou número da cotação..."
            className="w-full border border-gray-200 rounded-lg pl-8 pr-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
          />
        </div>
        <button
          onClick={() => setOnlyFailed(v => !v)}
          className={`flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors ${
            onlyFailed ? 'bg-red-50 border-red-300 text-red-700' : 'border-gray-200 text-gray-500 hover:border-red-200'
          }`}
        >
          <XCircle size={13} /> Só falhas
        </button>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3 mb-3 text-sm text-red-700 flex items-center gap-2">
          <AlertTriangle size={14} className="shrink-0" /> {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-10">
          <div className="w-6 h-6 border-4 border-weg-blue border-t-transparent rounded-full animate-spin" />
        </div>
      ) : filtered.length === 0 ? (
        <p className="text-center text-gray-400 text-sm py-10">Nenhuma sincronização registrada ainda.</p>
      ) : (
        <div className="overflow-x-auto -mx-5 px-5">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 text-left text-xs text-gray-400 uppercase tracking-wide">
                <th className="py-2 pr-3 font-semibold">Quando</th>
                <th className="py-2 pr-3 font-semibold">Cotação</th>
                <th className="py-2 pr-3 font-semibold">Cliente</th>
                <th className="py-2 pr-3 font-semibold">Status</th>
                <th className="py-2 pr-3 font-semibold">Detalhe</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(r => {
                const st = CRM_STATUS_STYLE[r.status] || CRM_STATUS_STYLE.error
                const Icon = st.icon
                return (
                  <tr key={r.id} className="border-b border-gray-50 last:border-0 hover:bg-gray-50/60">
                    <td className="py-2 pr-3 text-gray-500 whitespace-nowrap">{fmtDt(r.created_at)}</td>
                    <td className="py-2 pr-3 font-mono text-xs text-gray-700">{r.numero_cotacao || '—'}</td>
                    <td className="py-2 pr-3 text-gray-700">{r.cliente_nome || '—'}</td>
                    <td className="py-2 pr-3">
                      <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full ${st.cls}`}>
                        <Icon size={12} /> {st.label}
                      </span>
                    </td>
                    <td className="py-2 pr-3 text-xs text-gray-400 max-w-xs truncate" title={r.reason || ''}>
                      {r.reason || (r.crm_status_code ? `HTTP ${r.crm_status_code}` : '—')}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ─── Feedbacks (item 28) ──────────────────────────────────────────────────────
const FEEDBACK_TIPO_LABEL = { sugestao: 'Sugestão', problema: 'Problema', avaliacao: 'Avaliação' }
const FEEDBACK_TIPO_CLS   = { sugestao: 'bg-blue-50 text-blue-700', problema: 'bg-red-50 text-red-700', avaliacao: 'bg-amber-50 text-amber-700' }

function FeedbackManagement({ onBadgeChange }) {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [tab, setTab] = useState('pendente') // 'pendente' | 'resolvido' | 'avaliacao'
  const [resolving, setResolving] = useState(null) // id em andamento
  const [respostas, setRespostas] = useState({}) // id -> texto da resposta
  const [screenshotModal, setScreenshotModal] = useState(null)

  const fetchRows = async () => {
    setLoading(true)
    setError('')
    const { data, error: err } = await listFeedbacks()
    setLoading(false)
    if (err) {
      console.error('[FeedbackManagement]', err)
      setError('Erro ao carregar feedbacks: ' + (err.message || 'erro desconhecido'))
      return
    }
    setRows(data)
    onBadgeChange?.(data.filter(f => f.status === 'pendente' && f.tipo !== 'avaliacao').length)
  }

  useEffect(() => { fetchRows() }, [])

  const filtered = useMemo(() => {
    if (tab === 'avaliacao') return rows.filter(f => f.tipo === 'avaliacao')
    return rows.filter(f => f.tipo !== 'avaliacao' && f.status === tab)
  }, [rows, tab])

  const mediaNotas = useMemo(() => {
    const notas = rows.filter(f => f.tipo === 'avaliacao' && f.nota).map(f => f.nota)
    return notas.length ? (notas.reduce((s, n) => s + n, 0) / notas.length) : null
  }, [rows])

  const fmtDt = d => new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })

  const marcarResolvido = async (id) => {
    setResolving(id)
    const { error: err } = await resolveFeedback(id, respostas[id] || '')
    if (!err) await notifyFeedbackResolvido({ feedbackId: id })
    setResolving(null)
    if (err) {
      console.error('[FeedbackManagement.resolve]', err)
      setError('Erro ao marcar como resolvido: ' + (err.message || 'erro desconhecido'))
      return
    }
    fetchRows()
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-5">
      <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
        <div>
          <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2">
            <MessageSquare size={18} className="text-weg-blue" /> Feedbacks
          </h3>
          <p className="text-xs text-gray-400 mt-0.5">
            Sugestões, problemas reportados e avaliações dos clientes.
            {mediaNotas != null && <span className="ml-1">Nota média: <strong className="text-amber-600">{mediaNotas.toFixed(1)} ★</strong></span>}
          </p>
        </div>
        <button onClick={fetchRows} className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-weg-blue px-3 py-1.5 rounded-lg hover:bg-gray-100">
          <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Atualizar
        </button>
      </div>

      <div className="flex gap-2 mb-4">
        {[
          { key: 'pendente', label: 'Pendentes' },
          { key: 'resolvido', label: 'Resolvidos' },
          { key: 'avaliacao', label: 'Avaliações' },
        ].map(t => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors ${
              tab === t.key ? 'bg-weg-blue text-white border-weg-blue' : 'border-gray-200 text-gray-500 hover:border-weg-blue'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3 mb-3 text-sm text-red-700 flex items-center gap-2">
          <AlertTriangle size={14} className="shrink-0" /> {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-10">
          <div className="w-6 h-6 border-4 border-weg-blue border-t-transparent rounded-full animate-spin" />
        </div>
      ) : filtered.length === 0 ? (
        <p className="text-center text-gray-400 text-sm py-10">Nada por aqui.</p>
      ) : (
        <div className="space-y-3">
          {filtered.map(f => (
            <div key={f.id} className="border border-gray-100 rounded-xl p-4">
              <div className="flex items-start justify-between gap-3 mb-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${FEEDBACK_TIPO_CLS[f.tipo]}`}>
                    {FEEDBACK_TIPO_LABEL[f.tipo]}
                  </span>
                  <p className="font-semibold text-sm text-gray-900">{f.profiles?.nome || 'Cliente'}</p>
                  {f.profiles?.empresa && <span className="text-xs text-gray-400">{f.profiles.empresa}</span>}
                  {f.pagina && <span className="text-xs text-gray-400">· tela: {f.pagina}</span>}
                </div>
                <span className="text-xs text-gray-400 whitespace-nowrap">{fmtDt(f.created_at)}</span>
              </div>

              {f.tipo === 'avaliacao' ? (
                <div className="flex items-center gap-0.5">
                  {[1, 2, 3, 4, 5].map(n => (
                    <Star key={n} size={16} className={f.nota >= n ? 'fill-amber-400 text-amber-400' : 'text-gray-200'} />
                  ))}
                </div>
              ) : (
                <>
                  <p className="text-sm text-gray-700 mb-2 whitespace-pre-wrap">{f.mensagem}</p>
                  {f.screenshot && (
                    <button onClick={() => setScreenshotModal(f.screenshot)} className="mb-2">
                      <img src={f.screenshot} alt="Print anexado" className="h-20 rounded-lg border border-gray-200 hover:opacity-80" />
                    </button>
                  )}
                  {f.status === 'resolvido' ? (
                    <p className="text-xs text-green-700 bg-green-50 rounded-lg px-3 py-2 inline-block">
                      ✓ Resolvido{f.resposta_admin ? `: ${f.resposta_admin}` : ''}
                    </p>
                  ) : (
                    <div className="flex items-center gap-2 mt-2">
                      <input
                        value={respostas[f.id] || ''}
                        onChange={e => setRespostas(r => ({ ...r, [f.id]: e.target.value }))}
                        placeholder="Resposta opcional pro cliente (vai na notificação)..."
                        className="flex-1 text-xs border border-gray-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-weg-blue"
                      />
                      <button
                        onClick={() => marcarResolvido(f.id)}
                        disabled={resolving === f.id}
                        className="text-xs font-semibold text-white bg-green-600 hover:bg-green-700 px-3 py-1.5 rounded-lg disabled:opacity-60 whitespace-nowrap"
                      >
                        {resolving === f.id ? 'Marcando…' : '✓ Marcar resolvido'}
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {screenshotModal && (
        <div className="fixed inset-0 bg-black/70 z-[9999] flex items-center justify-center p-4" onClick={() => setScreenshotModal(null)}>
          <img src={screenshotModal} alt="Print em tamanho maior" className="max-w-full max-h-full rounded-lg" />
        </div>
      )}
    </div>
  )
}

// ─── Kits Fechados Panel ──────────────────────────────────────────────────────
function KitsFechadosPanel({ onBadgeChange }) {
  const [quotes, setQuotes] = useState([])
  const [loading, setLoading] = useState(true)
  const [acting, setActing] = useState({})
  const [actionError, setActionError] = useState('')
  const flashActionError = (msg) => { setActionError(msg); setTimeout(() => setActionError(''), 6000) }
  const fmt = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  const fmtDt = d => d ? new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'

  const fetchQuotes = async (silent = false) => {
    if (!silent) setLoading(true)
    const { data } = await supabase
      .from('quotes')
      .select('*, profiles:user_id(nome, empresa, telefone, cnpj), quote_items(*)')
      .in('status', ['fechado', 'faturado', 'em_transporte', 'implantado', 'perdida'])
      .order('created_at', { ascending: false })
      .order('ordem', { foreignTable: 'quote_items' })
    const list = data || []
    setQuotes(list)
    const pendCount = list.filter(q => ['fechado', 'faturado', 'em_transporte'].includes(q.status)).length
    onBadgeChange?.(pendCount)
    if (!silent) setLoading(false)
  }

  useEffect(() => {
    fetchQuotes()
    // Polling a cada 30s para capturar novos kits fechados por clientes
    const id = setInterval(() => fetchQuotes(true), 30_000)
    return () => clearInterval(id)
  }, [])

  const updateStatus = async (id, status, ovNumero = null, extraData = {}) => {
    setActing(a => ({ ...a, [id]: status }))
    const q = quotes.find(q => q.id === id)
    const patch = { status }
    const dataFields = {}
    if (ovNumero) dataFields.ov_numero = ovNumero
    Object.assign(dataFields, extraData)
    if (Object.keys(dataFields).length > 0) {
      patch.data = { ...(q?.data || {}), ...dataFields }
    }
    const { error } = await supabase.from('quotes').update(patch).eq('id', id)
    setActing(a => ({ ...a, [id]: null }))
    if (error) {
      console.error('[updateStatus]', error)
      flashActionError(`Erro ao atualizar status do pedido: ${error.message || 'tente novamente.'}`)
      return
    }
    setQuotes(qs => {
      const updated = qs.map(q => q.id === id
        ? { ...q, status, data: Object.keys(dataFields).length > 0 ? { ...(q.data || {}), ...dataFields } : q.data }
        : q)
      onBadgeChange?.(updated.filter(q => ['fechado', 'implantado', 'faturado', 'em_transporte'].includes(q.status)).length)
      return updated
    })

    // Notifica cliente sobre avanço do status do pedido — só depois de
    // confirmar que a gravação deu certo, senão o cliente recebe aviso de
    // "pedido faturado" mesmo quando o banco não mudou de verdade.
    if (q && ['implantado', 'faturado', 'em_transporte'].includes(status)) {
      try { notifyKitStatusChanged({ quoteId: id, status }) } catch (_) {}
    }
  }

  const pending   = quotes.filter(q => ['fechado', 'implantado', 'faturado', 'em_transporte'].includes(q.status))
  const concluido = quotes.filter(q => q.status === 'em_transporte')
  const lost      = quotes.filter(q => q.status === 'perdida')

  const KitCard = ({ q }) => {
    const kd = q.data || {}
    const [confirmMode, setConfirmMode] = useState(null)
    // 'implant_ov' | 'faturado_nf' | 'transporte' | 'perdida'
    const [ovNumber, setOvNumber] = useState('')
    const [nfNumber, setNfNumber] = useState('')
    const busy = acting[q.id]
    const isPerd       = q.status === 'perdida'
    const isFechado    = q.status === 'fechado'
    const isImplant    = q.status === 'implantado'
    const isFaturado   = q.status === 'faturado'
    const isTransporte = q.status === 'em_transporte'
    const isConcluido  = isTransporte

    const reset = () => { setConfirmMode(null); setOvNumber(''); setNfNumber('') }

    return (
      <div className={`bg-white rounded-2xl border-2 shadow-sm p-5 space-y-4 ${
        isConcluido ? 'border-emerald-200' : isPerd ? 'border-red-200'
          : isImplant ? 'border-indigo-200' : isFaturado ? 'border-sky-200'
          : 'border-orange-200'
      }`}>
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 mb-1">
              {kd.numero_orcamento && (
                <span className="font-mono font-bold text-xs text-weg-blue bg-weg-blue/10 px-2 py-0.5 rounded-full">
                  {kd.numero_orcamento}{(kd.revisao || 0) > 0 ? ` · Rev.${kd.revisao}` : ''}
                </span>
              )}
              {isConcluido && (
                <span className="text-xs bg-emerald-100 text-emerald-700 font-semibold px-2 py-0.5 rounded-full flex items-center gap-1">
                  🚛 Em Transporte
                </span>
              )}
              {isPerd && (
                <span className="text-xs bg-red-100 text-red-600 font-semibold px-2 py-0.5 rounded-full flex items-center gap-1">
                  <XCircle size={10} /> Perdida
                </span>
              )}
              {isFechado && (
                <span className="text-xs bg-orange-100 text-orange-700 font-semibold px-2 py-0.5 rounded-full flex items-center gap-1 animate-pulse">
                  <Package size={10} /> Kit Fechado
                </span>
              )}
              {isImplant && (
                <span className="text-xs bg-indigo-100 text-indigo-700 font-semibold px-2 py-0.5 rounded-full flex items-center gap-1 animate-pulse">
                  🔧 Pedido Implantando
                </span>
              )}
              {isFaturado && (
                <span className="text-xs bg-sky-100 text-sky-700 font-semibold px-2 py-0.5 rounded-full flex items-center gap-1 animate-pulse">
                  🧾 Pedido Faturado
                </span>
              )}
            </div>
            <p className="font-bold text-gray-900">{q.nome_projeto || `Kit ${q.kwp} kWp`}</p>
          </div>
          <div className="text-right shrink-0">
            <p className="font-bold text-xl text-gray-900">{fmt(q.total_final)}</p>
            <p className="text-xs text-gray-400">{q.kwp} kWp</p>
          </div>
        </div>

        {/* Client info */}
        <div className="bg-gray-50 rounded-xl p-3 space-y-1.5 text-xs text-gray-600">
          <div className="flex items-center gap-2">
            <Users size={12} className="text-gray-400 shrink-0" />
            <span className="font-semibold">{q.profiles?.nome || '—'}</span>
            {q.profiles?.empresa && <span className="text-gray-400">— {q.profiles.empresa}</span>}
          </div>
          {q.profiles?.telefone && (
            <div className="flex items-center gap-2">
              <Phone size={12} className="text-gray-400 shrink-0" />
              <span>{q.profiles.telefone}</span>
            </div>
          )}
          {q.profiles?.cnpj && (
            <div className="flex items-center gap-2">
              <FileText size={12} className="text-gray-400 shrink-0" />
              <span className="font-mono">{q.profiles.cnpj}</span>
            </div>
          )}
          <div className="flex items-center gap-2">
            <CalendarDays size={12} className="text-gray-400 shrink-0" />
            <span>{fmtDt(q.created_at)}</span>
          </div>
          {q.frete_nome && (
            <div className="flex items-center gap-2">
              <Truck size={12} className="text-gray-400 shrink-0" />
              <span className="truncate">{q.frete_nome}</span>
            </div>
          )}
        </div>

        {/* Kit summary */}
        {kd.panel && (
          <div className="text-xs text-gray-500 space-y-0.5 border-t border-gray-100 pt-3">
            <p>☀️ <strong>{kd.panelQty}×</strong> {kd.panel.modelo || kd.panel.nome}</p>
            {kd.inverter && <p>⚡ <strong>{kd.inverterQty || 1}×</strong> {kd.inverter.modelo || kd.inverter.nome}</p>}
            {Array.isArray(kd.inverters) && kd.inverters.map((i, idx) => (
              <p key={idx}>⚡ <strong>{i.qty}×</strong> {i.inverter?.modelo || i.inverter?.nome}</p>
            ))}
            {kd.estruturaRoofType && <p>🏗️ {kd.estruturaRoofType}</p>}
          </div>
        )}

        {/* FECHADO: Confirmar Pedido Implantando? */}
        {isFechado && (
          confirmMode === 'implant_ov' ? (
            <div className="bg-indigo-50 border border-indigo-200 rounded-xl p-4 space-y-3">
              <p className="text-sm font-semibold text-indigo-800">Confirmar implantação</p>
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">
                  Número da OV <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={ovNumber}
                  onChange={e => setOvNumber(e.target.value)}
                  placeholder="Ex: OV-2026-001"
                  autoFocus
                  className="w-full text-sm border-2 border-indigo-200 focus:border-indigo-500 rounded-lg px-3 py-2 focus:outline-none bg-white font-mono"
                />
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => { if (ovNumber.trim()) { updateStatus(q.id, 'implantado', ovNumber.trim()); reset() } }}
                  disabled={!!busy || !ovNumber.trim()}
                  className="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2 rounded-lg text-xs flex items-center justify-center gap-1 disabled:opacity-50">
                  {busy ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> : <><CheckCircle2 size={14} /> Confirmar implantação</>}
                </button>
                <button onClick={reset} className="px-3 py-2 border border-gray-200 text-gray-500 rounded-lg text-xs hover:bg-gray-50">Cancelar</button>
              </div>
            </div>
          ) : confirmMode === 'perdida' ? (
            <div className="bg-red-50 border border-red-200 rounded-xl p-3">
              <p className="text-sm font-semibold text-red-700 mb-2">Marcar como proposta perdida?</p>
              <div className="flex gap-2">
                <button onClick={() => { updateStatus(q.id, 'perdida'); reset() }} disabled={!!busy}
                  className="flex-1 bg-red-500 hover:bg-red-600 text-white font-semibold py-2 rounded-lg text-xs flex items-center justify-center gap-1 disabled:opacity-60">
                  {busy ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> : <><XCircle size={14} /> Sim, perdida</>}
                </button>
                <button onClick={reset} className="px-3 py-2 border border-gray-200 text-gray-500 rounded-lg text-xs hover:bg-gray-50">Cancelar</button>
              </div>
            </div>
          ) : (
            <div className="bg-orange-50 border-2 border-orange-200 rounded-xl p-4">
              <p className="text-sm font-semibold text-orange-800 mb-3">📦 Confirmar Pedido Implantando?</p>
              <div className="flex gap-2">
                <button onClick={() => setConfirmMode('implant_ov')}
                  className="flex-1 bg-green-600 hover:bg-green-700 text-white font-bold py-3 rounded-xl text-sm flex items-center justify-center gap-2">
                  <CheckCircle2 size={16} /> Sim
                </button>
                <button onClick={() => setConfirmMode('perdida')}
                  className="px-4 py-3 border-2 border-red-200 bg-red-50 hover:bg-red-100 text-red-600 font-semibold rounded-xl text-sm flex items-center justify-center gap-1">
                  <XCircle size={15} /> Rejeitar
                </button>
              </div>
            </div>
          )
        )}

        {/* IMPLANTADO: Confirmar Pedido Faturado? */}
        {isImplant && (
          confirmMode === 'faturado_nf' ? (
            <div className="bg-sky-50 border border-sky-200 rounded-xl p-4 space-y-3">
              <p className="text-sm font-semibold text-sky-800">Confirmar faturamento</p>
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">
                  Número da NF <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={nfNumber}
                  onChange={e => setNfNumber(e.target.value)}
                  placeholder="Ex: NF-2026-001"
                  autoFocus
                  className="w-full text-sm border-2 border-sky-200 focus:border-sky-500 rounded-lg px-3 py-2 focus:outline-none bg-white font-mono"
                />
                {kd.ov_numero && (
                  <p className="text-xs text-gray-400 mt-1.5">OV: <strong className="font-mono text-gray-600">{kd.ov_numero}</strong></p>
                )}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => { if (nfNumber.trim()) { updateStatus(q.id, 'faturado', null, { nf_numero: nfNumber.trim() }); reset() } }}
                  disabled={!!busy || !nfNumber.trim()}
                  className="flex-1 bg-sky-600 hover:bg-sky-700 text-white font-semibold py-2 rounded-lg text-xs flex items-center justify-center gap-1 disabled:opacity-50">
                  {busy ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> : <><CheckCircle2 size={14} /> Confirmar faturamento</>}
                </button>
                <button onClick={reset} className="px-3 py-2 border border-gray-200 text-gray-500 rounded-lg text-xs hover:bg-gray-50">Cancelar</button>
              </div>
            </div>
          ) : (
            <div className="bg-indigo-50 border-2 border-indigo-200 rounded-xl p-4">
              <p className="text-sm font-semibold text-indigo-800 mb-1">🔧 Pedido Implantando</p>
              {kd.ov_numero && <p className="text-xs text-indigo-600 font-mono mb-3">OV: <strong>{kd.ov_numero}</strong></p>}
              <p className="text-sm font-semibold text-sky-700 mb-3">Confirmar Pedido Faturado?</p>
              <button onClick={() => setConfirmMode('faturado_nf')}
                className="w-full bg-sky-600 hover:bg-sky-700 text-white font-bold py-3 rounded-xl text-sm flex items-center justify-center gap-2">
                <CheckCircle2 size={16} /> Sim, faturado
              </button>
            </div>
          )
        )}

        {/* FATURADO: Confirmar Em Transporte? */}
        {isFaturado && (
          confirmMode === 'transporte' ? (
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3">
              <p className="text-sm font-semibold text-emerald-700 mb-2">Confirmar envio em transporte?</p>
              <div className="flex gap-2">
                <button onClick={() => { updateStatus(q.id, 'em_transporte'); reset() }} disabled={!!busy}
                  className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-2 rounded-lg text-xs flex items-center justify-center gap-1 disabled:opacity-60">
                  {busy ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> : <><CheckCircle2 size={14} /> Confirmar</>}
                </button>
                <button onClick={reset} className="px-3 py-2 border border-gray-200 text-gray-500 rounded-lg text-xs hover:bg-gray-50">Cancelar</button>
              </div>
            </div>
          ) : (
            <div className="bg-sky-50 border-2 border-sky-200 rounded-xl p-4">
              <p className="text-sm font-semibold text-sky-800 mb-1">🧾 Pedido Faturado</p>
              {kd.ov_numero && <p className="text-xs text-sky-600 font-mono">OV: <strong>{kd.ov_numero}</strong></p>}
              {kd.nf_numero && <p className="text-xs text-sky-600 font-mono mb-3">NF: <strong>{kd.nf_numero}</strong></p>}
              <p className="text-sm font-semibold text-emerald-700 mb-3 mt-2">Confirmar Em Transporte?</p>
              <button onClick={() => setConfirmMode('transporte')}
                className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 rounded-xl text-sm flex items-center justify-center gap-2">
                🚛 Sim, em transporte
              </button>
            </div>
          )
        )}

        {isConcluido && (
          <div className="bg-emerald-50 rounded-xl px-3 py-2 space-y-0.5">
            <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700">
              <CheckCircle2 size={13} /> Em Transporte — pedido concluído
            </div>
            {kd.ov_numero && (
              <p className="text-xs text-emerald-600 font-mono pl-5">OV: <strong>{kd.ov_numero}</strong></p>
            )}
            {kd.nf_numero && (
              <p className="text-xs text-emerald-600 font-mono pl-5">NF: <strong>{kd.nf_numero}</strong></p>
            )}
          </div>
        )}
        {isPerd && (
          <div className="flex items-center gap-2 text-xs font-semibold text-red-600 bg-red-50 rounded-xl px-3 py-2">
            <XCircle size={13} /> Proposta marcada como perdida
          </div>
        )}
      </div>
    )
  }

  if (loading) return (
    <div className="flex items-center justify-center py-24">
      <div className="w-8 h-8 border-4 border-weg-blue border-t-transparent rounded-full animate-spin" />
    </div>
  )

  return (
    <div className="space-y-8">
      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4 flex items-center gap-2 text-red-700 text-sm">
          <AlertTriangle size={16} /> {actionError}
        </div>
      )}
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2">
            <CheckCircle2 size={20} className="text-emerald-500" /> Kits Fechados
          </h3>
          <p className="text-xs text-gray-400 mt-0.5">
            {pending.length} em andamento · {concluido.length} em transporte · {lost.length} perdidos
          </p>
        </div>
        <button onClick={fetchQuotes} className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-weg-blue px-3 py-2 rounded-lg hover:bg-gray-100">
          <RefreshCw size={14} /> Atualizar
        </button>
      </div>

      {/* Awaiting implantation */}
      <section>
        <div className="flex items-center gap-2 mb-3">
          <h4 className="font-bold text-gray-800 text-sm flex items-center gap-1.5">
            <Package size={15} className="text-orange-500" /> Aguardando Confirmação
          </h4>
          {pending.length > 0 && (
            <span className="bg-orange-500 text-white text-xs font-bold px-2 py-0.5 rounded-full animate-pulse">{pending.length}</span>
          )}
        </div>
        {pending.length === 0 ? (
          <div className="bg-green-50 border border-green-200 rounded-2xl py-10 text-center">
            <CheckCircle2 size={32} className="text-green-400 mx-auto mb-2" />
            <p className="text-green-700 font-semibold text-sm">Nenhum kit aguardando confirmação</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {pending.map(q => <KitCard key={q.id} q={q} />)}
          </div>
        )}
      </section>

      {/* Concluídos (em transporte) */}
      {concluido.length > 0 && (
        <section>
          <h4 className="font-bold text-gray-800 text-sm flex items-center gap-1.5 mb-3">
            <CheckCircle2 size={15} className="text-emerald-500" /> Em Transporte
            <span className="bg-emerald-100 text-emerald-700 text-xs font-bold px-2 py-0.5 rounded-full">{concluido.length}</span>
          </h4>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {concluido.map(q => <KitCard key={q.id} q={q} />)}
          </div>
        </section>
      )}

      {/* Lost */}
      {lost.length > 0 && (
        <section>
          <h4 className="font-bold text-gray-800 text-sm flex items-center gap-1.5 mb-3">
            <XCircle size={15} className="text-red-500" /> Propostas Perdidas
            <span className="bg-red-100 text-red-600 text-xs font-bold px-2 py-0.5 rounded-full">{lost.length}</span>
          </h4>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {lost.map(q => <KitCard key={q.id} q={q} />)}
          </div>
        </section>
      )}

      {quotes.length === 0 && (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm py-20 text-center">
          <Package size={48} className="text-gray-200 mx-auto mb-4" />
          <h3 className="text-lg font-semibold text-gray-500 mb-2">Nenhum kit fechado ainda</h3>
          <p className="text-sm text-gray-400">Quando clientes fecharem kits, eles aparecerão aqui para confirmação.</p>
        </div>
      )}
    </div>
  )
}

// ─── Datasheets por linha de inversor (item 45) ───────────────────────────────
function DatasheetsPanel({ products }) {
  const { datasheetsByLinha, reloadDatasheets, updateProducts } = useProducts()
  // Importar vários PDFs de uma vez (plano montado pelo nome dos arquivos)
  const [bulkFiles, setBulkFiles] = useState(null)   // File[]
  const [bulkPlan, setBulkPlan]   = useState(null)
  const [bulkBusy, setBulkBusy]   = useState('')
  const [showLinhas, setShowLinhas] = useState(false)
  // Links por linha são carregados uma vez quando o app abre — recarrega ao
  // abrir o painel pra não mostrar "sem link" de algo que já foi salvo.
  useEffect(() => { reloadDatasheets() }, [reloadDatasheets])
  const [savingLinha, setSavingLinha] = useState(null)
  const [uploadingLinha, setUploadingLinha] = useState(null)
  const [draftByLinha, setDraftByLinha] = useState({})
  const [importing, setImporting] = useState(false)
  const [msg, setMsg] = useState('')

  // Linhas realmente presentes no catálogo (via getInverterSpecs), não uma
  // lista estática — se um dia entrar uma linha nova no catálogo, ela
  // aparece aqui sozinha.
  const linhas = useMemo(() => {
    const set = new Set()
    products.forEach(p => {
      const linha = getInverterSpecs(p)?.linha
      if (linha) set.add(linha)
    })
    return [...set].sort()
  }, [products])

  const semLink = linhas.filter(l => !datasheetsByLinha[l])

  const pickBulk = (fileList) => {
    const files = Array.from(fileList || []).filter(f => /\.pdf$/i.test(f.name))
    if (!files.length) return
    setMsg('')
    setBulkFiles(files)
    setBulkPlan(planDatasheetImport(files, products, p => getInverterSpecs(p)?.linha || null))
  }

  const applyBulk = async () => {
    if (!bulkPlan) return
    const usados = [...new Map(
      [...bulkPlan.linhas.map(l => l.file), ...bulkPlan.modelos.map(m => m.file)].map(f => [f.name, f])
    ).values()]
    const urlPorArquivo = {}
    try {
      for (let i = 0; i < usados.length; i++) {
        const f = usados[i]
        setBulkBusy(`Enviando ${i + 1} de ${usados.length}: ${f.name}`)
        const original = bulkFiles.find(x => x.name === f.name)
        const { url, error } = await uploadDatasheetFile(original, f.name.replace(/\.pdf$/i, ''))
        if (error) throw new Error(`${f.name}: ${error.message}`)
        urlPorArquivo[f.name] = url
      }
      setBulkBusy('Salvando links das linhas…')
      for (const { linha, file } of bulkPlan.linhas) {
        const { error } = await upsertDatasheet(linha, urlPorArquivo[file.name])
        if (error) throw new Error(`${linha}: ${error.message}`)
      }
      setBulkBusy('Salvando PDFs por modelo…')
      updateProducts(Object.fromEntries(bulkPlan.modelos.map(({ product, file }) => [product.id, { datasheetUrl: urlPorArquivo[file.name] }])))
      await reloadDatasheets()
      setMsg(import.meta.env.DEV
        ? `${usados.length} PDFs enviados e ${bulkPlan.linhas.length} linhas salvas. Atenção: em desenvolvimento o catálogo é local — os ${bulkPlan.modelos.length} PDFs por modelo NÃO ficam salvos; aplique de novo no site publicado.`
        : `${usados.length} PDFs enviados: ${bulkPlan.linhas.length} linhas e ${bulkPlan.modelos.length} modelos atualizados.`)
      setBulkPlan(null); setBulkFiles(null)
    } catch (e) {
      setMsg(`Erro ao importar datasheets — ${e.message}`)
    }
    setBulkBusy('')
  }

  const salvarLinha = async (linha) => {
    const url = (draftByLinha[linha] ?? datasheetsByLinha[linha] ?? '').trim()
    if (!url) return
    setSavingLinha(linha)
    const { error } = await upsertDatasheet(linha, url)
    setSavingLinha(null)
    if (error) { setMsg(`Erro ao salvar ${linha}: ${error.message}`); return }
    await reloadDatasheets()
    setMsg('')
  }

  const uploadArquivoLinha = async (linha, file) => {
    if (!file) return
    setUploadingLinha(linha)
    setMsg('')
    const { url, error } = await uploadDatasheetFile(file, linha)
    if (error) { setUploadingLinha(null); setMsg(`Erro ao subir PDF de ${linha}: ${error.message}`); return }
    const { error: saveError } = await upsertDatasheet(linha, url)
    setUploadingLinha(null)
    if (saveError) { setMsg(`Erro ao salvar ${linha}: ${saveError.message}`); return }
    await reloadDatasheets()
    setMsg(`PDF de ${linha} enviado e salvo.`)
  }

  const handleImportFile = async (file) => {
    if (!file) return
    setImporting(true)
    setMsg('')
    try {
      const buf = await file.arrayBuffer()
      const wb = XLSX.read(buf, { type: 'array' })
      const sheet = wb.Sheets[wb.SheetNames[0]]
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' })
      const { error, count } = await importDatasheetsFromRows(rows)
      if (error) throw error
      await reloadDatasheets()
      setMsg(`${count} linha${count !== 1 ? 's' : ''} importada${count !== 1 ? 's' : ''} com sucesso.`)
    } catch (e) {
      setMsg(`Erro ao importar planilha: ${e.message || 'erro desconhecido'}`)
    }
    setImporting(false)
  }

  return (
    <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4 mb-5">
      <div className="flex items-center justify-between flex-wrap gap-3 mb-1">
        <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2">
          <FileText size={18} className="text-weg-blue" /> Datasheets por linha
        </h3>
        <div className="flex items-center gap-2 flex-wrap">
        <label className="flex items-center gap-1.5 text-sm text-white bg-weg-blue hover:bg-weg-blue/90 px-3 py-2 rounded-lg cursor-pointer font-semibold">
          <ArrowUpFromLine size={14} /> Importar vários PDFs
          <input
            type="file"
            accept="application/pdf"
            multiple
            className="hidden"
            onChange={e => { pickBulk(e.target.files); e.target.value = '' }}
          />
        </label>
        <label className="flex items-center gap-1.5 text-sm text-gray-600 border border-gray-200 hover:border-weg-blue px-3 py-2 rounded-lg cursor-pointer font-semibold">
          <ArrowUpFromLine size={14} /> {importing ? 'Importando…' : 'Importar planilha (linha, link)'}
          <input
            type="file"
            accept=".xlsx,.xls,.csv"
            className="hidden"
            disabled={importing}
            onChange={e => { handleImportFile(e.target.files?.[0]); e.target.value = '' }}
          />
        </label>
        </div>
      </div>
      <p className="text-xs text-gray-400 mb-3">
        Um link por linha (ex: SIW300H) cobre todos os modelos dessa linha. Pra um modelo específico usar um
        datasheet diferente, edite o produto em "Novo produto"/editar e preencha o campo Datasheet dele.
      </p>

      {/* Prévia da importação de vários PDFs */}
      {bulkPlan && (
        <div className="border border-weg-blue/30 rounded-xl mb-3 overflow-hidden">
          <div className="bg-weg-blue/5 px-4 py-3 flex items-center justify-between gap-3 flex-wrap border-b border-weg-blue/20">
            <p className="text-sm font-semibold text-gray-900">
              {bulkFiles.length} PDFs lidos — {bulkPlan.linhas.length} linha{bulkPlan.linhas.length !== 1 ? 's' : ''} e {bulkPlan.modelos.length} modelo{bulkPlan.modelos.length !== 1 ? 's' : ''} vão receber datasheet
            </p>
            <div className="flex items-center gap-2">
              <button
                onClick={applyBulk}
                disabled={!!bulkBusy || (!bulkPlan.linhas.length && !bulkPlan.modelos.length)}
                className="text-xs font-semibold text-white bg-green-600 hover:bg-green-700 px-3 py-1.5 rounded-lg disabled:opacity-50"
              >
                {bulkBusy ? 'Enviando…' : 'Aplicar'}
              </button>
              <button onClick={() => { setBulkPlan(null); setBulkFiles(null) }} disabled={!!bulkBusy} className="text-xs font-semibold text-gray-500 hover:bg-gray-100 px-3 py-1.5 rounded-lg">
                Cancelar
              </button>
            </div>
          </div>
          {bulkBusy && <p className="px-4 py-2 text-xs text-weg-blue font-semibold border-b border-weg-blue/10">{bulkBusy}</p>}
          <div className="max-h-80 overflow-y-auto text-xs divide-y divide-gray-100">
            {bulkPlan.linhas.length > 0 && (
              <div className="px-4 py-2">
                <p className="font-bold text-gray-500 uppercase tracking-wide text-[10px] mb-1">PDF padrão da linha</p>
                {bulkPlan.linhas.map(({ linha, file }) => (
                  <p key={linha} className="py-0.5"><span className="font-mono font-bold text-weg-blue w-20 inline-block">{linha}</span> ← {file.name}
                    {datasheetsByLinha[linha] && <span className="text-amber-600"> (substitui o atual)</span>}
                  </p>
                ))}
              </div>
            )}
            {bulkPlan.modelos.length > 0 && (
              <div className="px-4 py-2">
                <p className="font-bold text-gray-500 uppercase tracking-wide text-[10px] mb-1">Modelos com PDF próprio</p>
                {bulkPlan.modelos.map(({ product, file }) => (
                  <p key={product.id} className="py-0.5"><span className="font-semibold text-gray-800">{product.nome}</span> ← {file.name}</p>
                ))}
              </div>
            )}
            {bulkPlan.ignorados.length > 0 && (
              <div className="px-4 py-2 text-gray-400">
                <p className="font-bold uppercase tracking-wide text-[10px] mb-1">Não usados</p>
                {bulkPlan.ignorados.map(({ file, motivo }) => (
                  <p key={file.name} className="py-0.5">{file.name} — {motivo}</p>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Resumo curto; a lista linha a linha só abre se o admin quiser editar */}
      <button
        onClick={() => setShowLinhas(v => !v)}
        className="w-full flex items-center gap-2 rounded-lg px-3 py-2 mb-3 text-xs text-left border border-gray-200 hover:bg-gray-50"
        aria-expanded={showLinhas}
      >
        {semLink.length === 0
          ? <CheckCircle2 size={13} className="text-green-500 shrink-0" />
          : <AlertTriangle size={13} className="text-amber-500 shrink-0" />}
        <span className="flex-1 text-gray-600">
          <strong className="text-gray-800">{linhas.length - semLink.length} de {linhas.length}</strong> linhas com datasheet
          {semLink.length > 0 && <> · sem link: <span className="text-amber-700">{semLink.join(', ')}</span></>}
        </span>
        <span className="text-weg-blue font-semibold whitespace-nowrap">{showLinhas ? 'Ocultar linhas' : 'Ver / editar linhas'}</span>
        <ChevronDown size={14} className={`text-gray-400 transition-transform ${showLinhas ? 'rotate-180' : ''}`} />
      </button>
      {msg && (
        <p className={`text-xs mb-3 rounded-lg px-3 py-2 ${msg.startsWith('Erro') ? 'bg-red-50 border border-red-200 text-red-700 font-semibold' : 'bg-green-50 border border-green-200 text-green-700'}`}>
          {msg}
          {/bucket not found/i.test(msg) && <span className="block font-normal mt-0.5">O bucket "datasheets" não existe no Supabase — rode a migration 20261126150001_datasheets_storage_bucket.sql.</span>}
          {/row-level security|violates|unauthorized|403/i.test(msg) && <span className="block font-normal mt-0.5">O Supabase recusou a gravação — confira se as políticas do bucket "datasheets" foram criadas (mesma migration) e se você está logado como admin.</span>}
        </p>
      )}

      {showLinhas && <div className="space-y-2">
        {linhas.map(linha => (
          <div key={linha} className="flex items-center gap-2">
            {datasheetsByLinha[linha]
              ? <CheckCircle2 size={14} className="text-green-500 shrink-0" />
              : <AlertTriangle size={14} className="text-amber-400 shrink-0" />}
            <span className="text-sm font-mono font-semibold text-gray-700 w-32 shrink-0">{linha}</span>
            <input
              type="text"
              value={draftByLinha[linha] ?? datasheetsByLinha[linha] ?? ''}
              onChange={e => setDraftByLinha(d => ({ ...d, [linha]: e.target.value }))}
              placeholder="https://..."
              className="flex-1 text-sm border border-gray-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-weg-blue"
            />
            <button
              onClick={() => salvarLinha(linha)}
              disabled={savingLinha === linha}
              className="text-xs font-semibold text-white bg-weg-blue hover:bg-weg-blue/90 px-3 py-1.5 rounded-lg disabled:opacity-60 shrink-0"
            >
              {savingLinha === linha ? 'Salvando…' : 'Salvar'}
            </button>
            <label className="text-xs font-semibold text-gray-600 border border-gray-200 hover:border-weg-blue px-3 py-1.5 rounded-lg cursor-pointer shrink-0">
              {uploadingLinha === linha ? 'Enviando…' : 'Subir PDF'}
              <input
                type="file"
                accept="application/pdf"
                className="hidden"
                disabled={uploadingLinha === linha}
                onChange={e => { uploadArquivoLinha(linha, e.target.files?.[0]); e.target.value = '' }}
              />
            </label>
          </div>
        ))}
      </div>}
    </div>
  )
}

// ─── Kits da Promoção (item 36) ────────────────────────────────────────────────
const PROMO_REGIAO_LABELS = {
  norte: 'Norte', nordeste: 'Nordeste', centro_oeste: 'Centro-Oeste', sudeste: 'Sudeste', sul: 'Sul',
}

const PROMO_KIT_EMPTY_FORM = {
  id: null, nome: '', desconto_pct: 5, data_inicio: '', data_fim: '', data_fim_original: null,
  ativo: true, fob_folder_url: '', moduloCodigo: '', moduloQty: 1, inversorCodigo: '', inversorQty: 1,
  preco_homologado: '',
}

function PromoKitsAdminPanel({ products }) {
  const fmtAdmin = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  const [kits, setKits] = useState([])
  const [regioes, setRegioes] = useState({})
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState(PROMO_KIT_EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [uploadingFolder, setUploadingFolder] = useState(false)
  const [uploadingRegiao, setUploadingRegiao] = useState(null)
  const [msg, setMsg] = useState('')

  const painels = products.filter(p => p.kitRole === KIT_ROLE.PANEL && p.preco)
  const inversores = products.filter(p => p.kitRole === KIT_ROLE.INVERTER && p.preco)

  const reload = async () => {
    const [k, r] = await Promise.all([listPromoKits(), listPromoRegioes()])
    setKits(k.data)
    setRegioes(r.data)
    setLoading(false)
  }
  useEffect(() => { reload() }, [])

  const modulo = painels.find(p => p.codigo === form.moduloCodigo)
  const inversor = inversores.find(p => p.codigo === form.inversorCodigo)
  const kwpCalc = modulo ? round2((modulo.potencia || 0) * (form.moduloQty || 0) / 1000) : 0
  const precoCalc = modulo && inversor
    ? round2((modulo.preco || 0) * (form.moduloQty || 0) + (inversor.preco || 0) * (form.inversorQty || 0))
    : 0

  const startEdit = (kit) => {
    setForm({
      id: kit.id, nome: kit.nome, desconto_pct: kit.desconto_pct,
      data_inicio: kit.data_inicio, data_fim: kit.data_fim, data_fim_original: kit.data_fim_original,
      ativo: kit.ativo, fob_folder_url: kit.fob_folder_url || '',
      moduloCodigo: kit.modulo?.codigo || '', moduloQty: kit.modulo?.qty || 1,
      inversorCodigo: kit.inversor?.codigo || '', inversorQty: kit.inversor?.qty || 1,
      preco_homologado: kit.preco_homologado,
    })
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
  const resetForm = () => setForm(PROMO_KIT_EMPTY_FORM)

  const handleUploadFolder = async (file) => {
    if (!file) return
    setUploadingFolder(true)
    const { url, error } = await uploadPromoFolder(file, form.nome || 'promo-kit')
    setUploadingFolder(false)
    if (error) { setMsg(`Erro ao subir folder: ${error.message}`); return }
    setForm(f => ({ ...f, fob_folder_url: url }))
  }

  const handleSave = async () => {
    if (!form.nome || !modulo || !inversor || !form.data_inicio || !form.data_fim) {
      setMsg('Preencha nome, módulo, inversor e as datas antes de salvar.')
      return
    }
    setSaving(true)
    setMsg('')
    const payload = {
      id: form.id || undefined,
      nome: form.nome,
      kwp: kwpCalc,
      modulo: { ...modulo, qty: form.moduloQty },
      inversor: { ...inversor, qty: form.inversorQty },
      itens_extra: [],
      preco_homologado: form.preco_homologado === '' ? precoCalc : Number(form.preco_homologado),
      desconto_pct: Number(form.desconto_pct) || 0,
      data_inicio: form.data_inicio,
      data_fim: form.data_fim,
      data_fim_original: form.data_fim_original || form.data_fim,
      fob_folder_url: form.fob_folder_url || null,
      ativo: form.ativo,
    }
    const { error } = await upsertPromoKit(payload)
    setSaving(false)
    if (error) { setMsg(`Erro ao salvar: ${error.message}`); return }
    resetForm()
    await reload()
  }

  const handleDelete = async (id) => {
    const { error } = await deletePromoKit(id)
    if (error) { setMsg(`Erro ao excluir: ${error.message}`); return }
    await reload()
  }

  const handleRegiaoSave = async (regiao, frete_valor, folder_url) => {
    const { error } = await upsertPromoRegiao(regiao, Number(frete_valor) || 0, folder_url || null)
    if (error) { setMsg(`Erro ao salvar frete de ${PROMO_REGIAO_LABELS[regiao]}: ${error.message}`); return }
    await reload()
  }

  const handleUploadRegiaoFolder = async (regiao, file) => {
    if (!file) return
    setUploadingRegiao(regiao)
    const { url, error } = await uploadPromoFolder(file, `regiao-${regiao}`)
    if (error) { setUploadingRegiao(null); setMsg(`Erro ao subir folder: ${error.message}`); return }
    await handleRegiaoSave(regiao, regioes[regiao]?.frete_valor || 0, url)
    setUploadingRegiao(null)
  }

  if (loading) return <div className="py-12 text-center text-sm text-gray-400">Carregando…</div>

  return (
    <div className="space-y-5">
      {msg && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">{msg}</p>}

      {/* Form: novo kit / editar kit */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4">
        <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2 mb-4">
          <Flame size={18} className="text-orange-500" /> {form.id ? 'Editar kit da promoção' : 'Novo kit da promoção'}
        </h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
          <div className="sm:col-span-2">
            <label className="block text-xs font-semibold text-gray-700 mb-1">Nome do kit *</label>
            <input value={form.nome} onChange={e => setForm(f => ({ ...f, nome: e.target.value }))}
              placeholder="Ex: Kit Premium 5kWp SIW300H"
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Módulo *</label>
            <select value={form.moduloCodigo} onChange={e => setForm(f => ({ ...f, moduloCodigo: e.target.value }))}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue">
              <option value="">Selecione...</option>
              {painels.map(p => <option key={p.codigo} value={p.codigo}>{p.nome} — {fmtAdmin(p.preco)}</option>)}
            </select>
          </div>
          <div className="flex gap-2">
            <div className="flex-1">
              <label className="block text-xs font-semibold text-gray-700 mb-1">Qtd. módulos</label>
              <input type="number" min="1" value={form.moduloQty}
                onChange={e => setForm(f => ({ ...f, moduloQty: Number(e.target.value) || 1 }))}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
            </div>
            <div className="shrink-0 pt-5 text-xs text-gray-400">{kwpCalc > 0 ? `${kwpCalc} kWp` : ''}</div>
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Inversor *</label>
            <select value={form.inversorCodigo} onChange={e => setForm(f => ({ ...f, inversorCodigo: e.target.value }))}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue">
              <option value="">Selecione...</option>
              {inversores.map(p => <option key={p.codigo} value={p.codigo}>{p.nome} — {fmtAdmin(p.preco)}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Qtd. inversores</label>
            <input type="number" min="1" value={form.inversorQty}
              onChange={e => setForm(f => ({ ...f, inversorQty: Number(e.target.value) || 1 }))}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Preço homologado (R$)</label>
            <input type="number" step="0.01" value={form.preco_homologado}
              onChange={e => setForm(f => ({ ...f, preco_homologado: e.target.value }))}
              placeholder={precoCalc > 0 ? `Sugerido: ${fmtAdmin(precoCalc)}` : ''}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Desconto (%)</label>
            <input type="number" step="0.5" value={form.desconto_pct}
              onChange={e => setForm(f => ({ ...f, desconto_pct: e.target.value }))}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Data início *</label>
            <input type="date" value={form.data_inicio}
              onChange={e => setForm(f => ({ ...f, data_inicio: e.target.value }))}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-700 mb-1">Data fim * {form.data_fim_original && form.data_fim > form.data_fim_original && <span className="text-blue-600 font-normal">(prorrogada)</span>}</label>
            <input type="date" value={form.data_fim}
              onChange={e => setForm(f => ({ ...f, data_fim: e.target.value }))}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue" />
          </div>
          <div className="flex items-center gap-2 pt-5">
            <input type="checkbox" id="promo-ativo" checked={form.ativo}
              onChange={e => setForm(f => ({ ...f, ativo: e.target.checked }))} />
            <label htmlFor="promo-ativo" className="text-sm text-gray-700">Ativo (visível pros clientes)</label>
          </div>
          <div className="sm:col-span-2">
            <label className="block text-xs font-semibold text-gray-700 mb-1">Folder FOB (PDF)</label>
            <div className="flex items-center gap-2">
              {form.fob_folder_url && (
                <a href={form.fob_folder_url} target="_blank" rel="noopener noreferrer" className="text-xs text-weg-blue hover:underline flex items-center gap-1">
                  <FileText size={12} /> Ver folder atual
                </a>
              )}
              <label className="text-xs font-semibold text-gray-600 border border-gray-200 hover:border-weg-blue px-3 py-1.5 rounded-lg cursor-pointer">
                {uploadingFolder ? 'Enviando…' : form.fob_folder_url ? 'Trocar PDF' : 'Subir PDF'}
                <input type="file" accept="application/pdf" className="hidden" disabled={uploadingFolder}
                  onChange={e => { handleUploadFolder(e.target.files?.[0]); e.target.value = '' }} />
              </label>
            </div>
          </div>
        </div>
        <div className="flex gap-2">
          <button onClick={handleSave} disabled={saving}
            className="flex items-center gap-1.5 bg-weg-blue hover:bg-weg-blue/90 text-white text-sm font-semibold px-4 py-2 rounded-lg disabled:opacity-60">
            <Save size={14} /> {saving ? 'Salvando…' : form.id ? 'Salvar alterações' : 'Criar kit da promoção'}
          </button>
          {form.id && (
            <button onClick={resetForm} className="text-sm text-gray-500 hover:bg-gray-100 px-4 py-2 rounded-lg">Cancelar edição</button>
          )}
        </div>
      </div>

      {/* Lista de kits */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-100 font-bold text-gray-900">Kits cadastrados ({kits.length})</div>
        {kits.length === 0 ? (
          <p className="text-sm text-gray-400 px-4 py-6 text-center">Nenhum kit da promoção cadastrado ainda.</p>
        ) : (
          <div className="divide-y divide-gray-50">
            {kits.map(kit => {
              const status = getPromoStatus(kit)
              return (
                <div key={kit.id} className="flex items-center justify-between gap-3 px-4 py-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="font-semibold text-gray-900">{kit.nome}</p>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">{PROMO_STATUS_LABELS[status.principal]}</span>
                      {status.prorrogada && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">Prorrogada</span>}
                      {!kit.ativo && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-200 text-gray-500">Desativado</span>}
                    </div>
                    <p className="text-xs text-gray-400 mt-0.5">
                      {kit.kwp} kWp · {fmtAdmin(kit.preco_homologado)} −{kit.desconto_pct}% · {kit.data_inicio} a {kit.data_fim}
                    </p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button onClick={() => startEdit(kit)} className="p-1.5 rounded-lg text-gray-400 hover:text-weg-blue hover:bg-blue-50"><Edit3 size={14} /></button>
                    <button onClick={() => handleDelete(kit.id)} className="p-1.5 rounded-lg text-gray-400 hover:text-red-500 hover:bg-red-50"><Trash2 size={14} /></button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Frete da promoção por região */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4">
        <h3 className="font-bold text-gray-900 text-lg mb-1">Frete da promoção por região</h3>
        <p className="text-xs text-gray-400 mb-3">Somado ao preço com desconto pra formar o preço final mostrado em cada região. Cada região também tem seu próprio folder de conferência.</p>
        <div className="space-y-2">
          {PROMO_REGIOES_KEYS.map(regiao => {
            const r = regioes[regiao]
            return (
              <div key={regiao} className="flex items-center gap-2">
                <span className="text-sm font-semibold text-gray-700 w-28 shrink-0">{PROMO_REGIAO_LABELS[regiao]}</span>
                <input
                  type="number" step="0.01"
                  defaultValue={r?.frete_valor || 0}
                  onBlur={e => handleRegiaoSave(regiao, e.target.value, r?.folder_url)}
                  className="w-32 text-sm border border-gray-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-weg-blue"
                />
                {r?.folder_url && (
                  <a href={r.folder_url} target="_blank" rel="noopener noreferrer" className="text-xs text-weg-blue hover:underline flex items-center gap-1">
                    <FileText size={12} /> Folder
                  </a>
                )}
                <label className="text-xs font-semibold text-gray-600 border border-gray-200 hover:border-weg-blue px-3 py-1.5 rounded-lg cursor-pointer shrink-0">
                  {uploadingRegiao === regiao ? 'Enviando…' : 'Subir folder'}
                  <input type="file" accept="application/pdf" className="hidden" disabled={uploadingRegiao === regiao}
                    onChange={e => { handleUploadRegiaoFolder(regiao, e.target.files?.[0]); e.target.value = '' }} />
                </label>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

// ─── Admin Dashboard (rendered only when authenticated) ───────────────────────
function AdminDashboard({ onLoadQuote }) {
  const { products, catalogLoading, tableInfo, activeListCodes, saveProducts, saveTableInfo, setActiveListCodes, clearActiveList, addProduct, updateProduct, deleteProduct, resetToDefaults, syncDefaultPrices, publishCatalog } = useProducts()
  const { profile, signOut } = useAuth()
  const [activeTab, setActiveTab] = useState('dashboard')
  const [search, setSearch] = useState('')
  const [catFilter, setCatFilter] = useState('Todos')
  const [showAdd, setShowAdd] = useState(false)
  const [showResetConfirm, setShowResetConfirm] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [syncMsg, setSyncMsg] = useState('')

  // Toda alteração do catálogo (importar xls, sincronizar preços, restaurar
  // padrão...) grava primeiro num rascunho no banco — só vira visível pra
  // todos os usuários quando alguém publica essa versão (ver publishCatalog
  // em ProductsContext.jsx). Antes, nada aqui chamava publishCatalog: o
  // admin via a lista nova (seu próprio cache local), mas o resto do
  // sistema continuava preso na última versão publicada, como se o upload
  // tivesse ficado só "no localhost" do admin. Agora essas ações publicam
  // sozinhas assim que terminam de salvar, sem precisar de um botão à parte.
  const [publishMsg, setPublishMsg] = useState('')
  const [publishError, setPublishError] = useState('')
  const autoPublish = async () => {
    const res = await publishCatalog()
    if (!res.ok) {
      setPublishError(res.error || 'Erro ao publicar o catálogo pra todos os usuários.')
      return
    }
    setPublishError('')
    setPublishMsg('Lista atualizada para todos os usuários.')
    setTimeout(() => setPublishMsg(''), 5000)
  }

  const handleImport = async (parsed, mode) => {
    if (catalogLoading) {
      // O catálogo real (publicado) ainda está carregando do servidor — até
      // ele chegar, "products" é só o bundle padrão embutido no código. Um
      // import nesse meio tempo mesclaria contra essa lista errada, perdendo
      // produtos que só existem na lista de verdade. Bloqueia e pede retry.
      setPublishError('O catálogo ainda está carregando — aguarde alguns segundos e tente importar de novo.')
      return
    }
    try {
      await doImport(parsed, mode)
      await autoPublish()
    } catch (e) {
      // Se qualquer gravação falhar no meio do caminho (ex: rascunho
      // indisponível, erro de rede), aborta ANTES de publicar — antes disso,
      // o código seguia até publishCatalog() mesmo com a gravação tendo
      // falhado, publicando um rascunho antigo e mostrando sucesso indevido.
      console.error('[handleImport]', e)
      setPublishError('Falha ao salvar a importação — publicação cancelada. Veja o aviso de erro e tente de novo.')
    }
  }

  const doImport = async (parsed, mode) => {
    const { products: imported, tableName } = parsed

    // Atualiza preços dos fixedProducts:
    // - SAP duplicado (ex: Solo tem 24 entradas com 15288210) → match por SAP+nome
    // - SAP único → match por SAP apenas (nome pode diferir entre planilhas)
    const sapCountInFixed = {}
    fixedProducts.forEach(fp => { sapCountInFixed[fp.codigo] = (sapCountInFixed[fp.codigo] || 0) + 1 })
    const updatedFixed = fixedProducts.map(fp => {
      const isDupSAP = sapCountInFixed[fp.codigo] > 1
      // Solo: mesmo nome nas duas faixas — casa também a faixa (soloTier)
      const mesmaFaixa = imp => !imp.soloTier || !fp.soloTier || imp.soloTier === fp.soloTier
      const match = isDupSAP
        ? imported.find(imp => imp.codigo === fp.codigo && imp.nome === fp.nome && mesmaFaixa(imp))
        : (imported.find(imp => imp.codigo === fp.codigo && imp.nome === fp.nome) || imported.find(imp => imp.codigo === fp.codigo))
      return match ? { ...fp, preco: match.preco, precoFrete: match.precoFrete } : fp
    })

    // Remove do imported os itens que já foram tratados como fixedProducts
    const fixedNomes = new Set(fixedProducts.map(f => f.nome))
    const importedRegular = imported.filter(imp => !fixedNomes.has(imp.nome))

    if (mode === 'full') {
      // Preserva estoque/estoque_previsao/kitRole dos produtos existentes por SAP
      const estoqueMap = {}
      products.forEach(p => {
        if (p.estoque || p.estoque_previsao || p.kitRole) {
          estoqueMap[p.codigo] = {
            estoque: p.estoque || 'Disponível',
            estoque_previsao: p.estoque_previsao || '',
            kitRole: p.kitRole,
          }
        }
      })
      const importedWithEstoque = importedRegular.map(p => {
        const ex = estoqueMap[p.codigo]
        return ex ? { ...p, estoque: ex.estoque, estoque_previsao: ex.estoque_previsao, kitRole: ex.kitRole ?? p.kitRole } : p
      })
      await saveProducts([...importedWithEstoque, ...updatedFixed])
    } else {
      // Atualiza preços por código SAP e adiciona produtos novos (apenas regulares)
      const base = products.filter(p => !fixedProducts.some(f => f.id === p.id))
      const bySAP = {}
      base.forEach(p => { bySAP[p.codigo] = p })
      const merged = [...base]
      const seen = new Set(base.map(p => p.codigo))

      importedRegular.forEach(imp => {
        if (bySAP[imp.codigo]) {
          const idx = merged.findIndex(p => p.codigo === imp.codigo)
          if (idx >= 0) merged[idx] = { ...merged[idx], preco: imp.preco, precoFrete: imp.precoFrete }
        } else if (!seen.has(imp.codigo)) {
          merged.push(imp)
          seen.add(imp.codigo)
        }
      })
      await saveProducts([...merged, ...updatedFixed])
    }

    // ── Salva whitelist com os SAP codes da lista importada ──
    // O catálogo e kit builder mostrarão apenas esses produtos
    await setActiveListCodes(imported.map(p => p.codigo))

    if (tableName) {
      await saveTableInfo({ ...tableInfo, nome: tableName })
    }
  }

  const filtered = useMemo(() => {
    let list = products
    if (catFilter !== 'Todos') list = list.filter(p => p.categoria === catFilter)
    if (search.trim()) {
      const q = search.toLowerCase()
      list = list.filter(p =>
        p.nome.toLowerCase().includes(q) ||
        p.codigo.toLowerCase().includes(q) ||
        (p.modelo || '').toLowerCase().includes(q)
      )
    }
    return list
  }, [products, catFilter, search])

  const handlePrint = () => {
    window.print()
  }

  // ── Export helpers ──────────────────────────────────────────────────────────
  const buildRows = (list) => list.map(p => ({
    'Item SAP':       p.codigo,
    'Nome':           p.nome,
    'Modelo':         p.modelo || '',
    'Categoria':      p.categoria,
    'Tipo':           p.tipo || '',
    'Fabricante':     p.fabricante || '',
    'Potência':       p.potencia != null ? p.potencia : '',
    'Unid. Potência': p.unidadePotencia || '',
    'Tensão':         p.tensao || '',
    'Fase':           p.fase || '',
    'Preço (R$)':     p.preco != null ? p.preco.toFixed(2).replace('.', ',') : 'Sob consulta',
    'Estoque':        p.estoque || '',
    'Descrição':      (p.descricao || '').replace(/"/g, "'"),
  }))

  const exportCSV = (scope) => {
    const list   = scope === 'all' ? products : filtered
    const rows   = buildRows(list)
    const cols   = Object.keys(rows[0])
    const escape = (v) => `"${String(v).replace(/"/g, '""')}"`
    const lines  = [
      cols.map(escape).join(';'),
      ...rows.map(r => cols.map(c => escape(r[c])).join(';')),
    ]
    const bom  = '﻿'
    const blob = new Blob([bom + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' })
    triggerDownload(blob, `WEG_Solar_${tableInfo.nome.replace(/\s/g, '_')}_${scope}.csv`)
  }

  const exportExcel = (scope) => {
    const list   = scope === 'all' ? products : filtered
    const rows   = buildRows(list)
    const cols   = Object.keys(rows[0])
    const esc    = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const header = cols.map(c => `<th style="background:#003087;color:#fff;padding:6px 10px;border:1px solid #ccc;white-space:nowrap">${esc(c)}</th>`).join('')
    const body   = rows.map(r =>
      `<tr>${cols.map((c, i) => `<td style="padding:5px 10px;border:1px solid #ddd;${i===6||i===8?'text-align:right':''}">${esc(r[c])}</td>`).join('')}</tr>`
    ).join('')
    const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">
<head><meta charset="UTF-8">
<style>body{font-family:Arial,sans-serif;font-size:11px}th{font-weight:bold}tr:nth-child(even)td{background:#f4f6f8}</style>
</head><body>
<h2 style="color:#003087;font-family:Arial">${esc(tableInfo.nome)}</h2>
<p style="font-size:10px;color:#666">Exportado em ${new Date().toLocaleDateString('pt-BR')} — ${list.length} itens</p>
<table border="1" cellspacing="0" cellpadding="0"><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>
</body></html>`
    const blob = new Blob([html], { type: 'application/vnd.ms-excel;charset=utf-8;' })
    triggerDownload(blob, `WEG_Solar_${tableInfo.nome.replace(/\s/g, '_')}_${scope}.xls`)
  }

  const triggerDownload = (blob, filename) => {
    const url = URL.createObjectURL(blob)
    const a   = document.createElement('a')
    a.href = url; a.download = filename; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const [showExportMenu, setShowExportMenu] = useState(false)
  const [pendingDiscounts, setPendingDiscounts] = useState(0)
  const [pendingImplants, setPendingImplants]   = useState(0)
  const [pendingUsers, setPendingUsers]         = useState(0)
  const [pendingFeedbacks, setPendingFeedbacks] = useState(0)

  // Carrega e atualiza badges de notificação
  const refreshBadges = () => {
    supabase.from('quotes').select('id', { count: 'exact', head: true })
      .eq('status', 'aguardando_desconto')
      .then(({ count }) => setPendingDiscounts(count || 0))
    supabase.from('quotes').select('id', { count: 'exact', head: true })
      .in('status', ['fechado', 'faturado', 'em_transporte'])
      .then(({ count }) => setPendingImplants(count || 0))
    supabase.from('profiles').select('id', { count: 'exact', head: true })
      .eq('status', 'pendente')
      .then(({ count }) => setPendingUsers(count || 0))
    // "avaliacao" não conta como pendência acionável — só sugestão/problema
    supabase.from('feedbacks').select('id', { count: 'exact', head: true })
      .eq('status', 'pendente').in('tipo', ['sugestao', 'problema'])
      .then(({ count }) => setPendingFeedbacks(count || 0))
  }
  useEffect(() => {
    refreshBadges()
    const id = setInterval(refreshBadges, 30_000)
    return () => clearInterval(id)
  }, [activeTab])

  const totalValue = filtered.reduce((sum, p) => sum + (p.preco || 0), 0)

  const TABS = [
    { key: 'dashboard',      icon: TrendingUp, label: 'Dashboard',      badge: 0 },
    { key: 'produtos',       icon: Package,    label: 'Produtos',       badge: 0 },
    { key: 'usuarios',       icon: Users,      label: 'Usuários',       badge: pendingUsers },
    { key: 'cotacoes',       icon: LayoutList, label: 'Cotações',       badge: pendingDiscounts },
    { key: 'kits_fechados',  icon: CheckCircle2, label: 'Kits Fechados', badge: pendingImplants },
    { key: 'notificacoes',   icon: Bell,       label: 'Notificações',   badge: 0 },
    { key: 'feedbacks',      icon: MessageSquare, label: 'Feedbacks',   badge: pendingFeedbacks },
    { key: 'promocoes',      icon: Flame,      label: 'Promoções',      badge: 0 },
  ]

  return (
    <div className="max-w-7xl mx-auto px-4 py-6">
      {/* Tab bar */}
      <div className="flex items-center gap-1 mb-5 bg-white rounded-xl border border-gray-200 p-1 overflow-x-auto scrollbar-none w-full md:w-fit">
        {TABS.map(tab => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            className={`flex items-center gap-1.5 px-3 md:px-4 py-2 rounded-lg text-sm font-medium transition-colors relative shrink-0 ${
              activeTab === tab.key
                ? 'bg-weg-blue text-white shadow-sm'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            <tab.icon size={15} /> {tab.label}
            {tab.badge > 0 && (
              <span className={`text-xs font-bold px-1.5 py-0.5 rounded-full min-w-[20px] text-center ${
                activeTab === tab.key ? 'bg-white text-weg-blue' : 'bg-red-500 text-white'
              }`}>
                {tab.badge}
              </span>
            )}
          </button>
        ))}
        <div className="ml-4 pl-3 border-l border-gray-200 flex items-center gap-1 shrink-0">
          <span className="text-xs text-gray-400 hidden sm:inline truncate max-w-[80px]">{profile?.nome}</span>
          <button
            onClick={signOut}
            title="Sair"
            className="p-1.5 rounded-lg text-gray-400 hover:text-red-500 hover:bg-red-50"
          >
            <LogOut size={14} />
          </button>
        </div>
      </div>

      {/* Tab: Dashboard */}
      {activeTab === 'dashboard' && <DashboardPanel onGoToTab={setActiveTab} />}

      {/* Tab: Usuários */}
      {activeTab === 'usuarios' && <UserManagement />}

      {/* Tab: Cotações */}
      {activeTab === 'cotacoes' && <QuoteManagement onLoadQuote={onLoadQuote} />}

      {/* Tab: Kits Fechados */}
      {activeTab === 'kits_fechados' && <KitsFechadosPanel onBadgeChange={setPendingImplants} />}

      {/* Tab: Notificações */}
      {activeTab === 'notificacoes' && <><NotificationSettings /><NotificationLogPanel /><CrmSyncLogPanel /></>}

      {/* Tab: Feedbacks */}
      {activeTab === 'feedbacks' && <FeedbackManagement onBadgeChange={setPendingFeedbacks} />}

      {/* Tab: Promoções */}
      {activeTab === 'promocoes' && <PromoKitsAdminPanel products={products} />}

      {/* Tab: Produtos */}
      {activeTab === 'produtos' && <>

      {/* Table info */}
      <div className="mb-5">
        <TableInfoEditor tableInfo={tableInfo} onSave={saveTableInfo} onImportClick={() => setShowImport(true)} catalogLoading={catalogLoading} />
      </div>

      {/* Datasheets por linha (item 45) */}
      <DatasheetsPanel products={products} />

      {/* Toolbar */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 p-4 mb-5">
        <div className="flex flex-wrap items-center gap-3">
          {/* Search */}
          <div className="relative flex-1 min-w-[200px]">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Buscar produto..."
              className="w-full border border-gray-200 rounded-lg pl-9 pr-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
            />
          </div>

          {/* Category filter */}
          <select
            value={catFilter}
            onChange={e => setCatFilter(e.target.value)}
            className="border border-gray-200 rounded-lg px-3 py-2 text-sm text-gray-700 focus:outline-none focus:ring-2 focus:ring-weg-blue"
          >
            <option value="Todos">Todas as categorias</option>
            {ALL_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
          </select>

          {/* Indicador de produtos ativos vs total */}
          {activeListCodes && activeListCodes.size > 0 && (() => {
            const ativos = products.filter(p => activeListCodes.has(p.codigo)).length
            const total  = products.length
            return (
              <div className="flex items-center gap-2 text-xs bg-blue-50 border border-weg-blue/20 rounded-lg px-3 py-2">
                <span className="font-bold text-weg-blue">{ativos}</span>
                <span className="text-gray-500">na lista atual</span>
                {total - ativos > 0 && (
                  <span className="text-gray-400">({total - ativos} ocultos)</span>
                )}
                <button
                  onClick={clearActiveList}
                  className="ml-1 text-gray-400 hover:text-red-500 underline text-xs"
                  title="Remover filtro — mostrar todos os produtos"
                >
                  remover filtro
                </button>
              </div>
            )
          })()}

          <div className="flex items-center gap-2 ml-auto flex-wrap">
            <button onClick={() => setShowAdd(true)} className="btn-primary flex items-center gap-1.5 text-sm px-4 py-2">
              <Plus size={15} /> Novo produto
            </button>

            {/* Export dropdown */}
            <div className="relative">
              <button
                onClick={() => setShowExportMenu(v => !v)}
                className="flex items-center gap-1.5 text-sm px-3 py-2 border-2 border-green-600 text-green-700 bg-green-50 hover:bg-green-100 rounded-lg font-semibold transition-colors"
              >
                <Download size={14} /> Exportar
                <ChevronDown size={13} className={`transition-transform ${showExportMenu ? 'rotate-180' : ''}`} />
              </button>

              {showExportMenu && (
                <>
                  {/* Backdrop */}
                  <div className="fixed inset-0 z-10" onClick={() => setShowExportMenu(false)} />
                  <div className="absolute right-0 mt-1.5 w-56 bg-white rounded-xl shadow-xl border border-gray-100 z-20 overflow-hidden">
                    <div className="px-3 py-2 bg-gray-50 border-b border-gray-100">
                      <p className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">Exportar todos os itens</p>
                    </div>
                    <button
                      onClick={() => { exportCSV('all'); setShowExportMenu(false) }}
                      className="w-full flex items-center gap-2.5 px-4 py-3 text-sm text-gray-700 hover:bg-green-50 hover:text-green-700 transition-colors"
                    >
                      <span className="text-lg">📄</span>
                      <div className="text-left">
                        <p className="font-semibold leading-tight">CSV — Todos ({products.length} itens)</p>
                        <p className="text-xs text-gray-400">Abre no Excel, Google Sheets</p>
                      </div>
                    </button>
                    <button
                      onClick={() => { exportExcel('all'); setShowExportMenu(false) }}
                      className="w-full flex items-center gap-2.5 px-4 py-3 text-sm text-gray-700 hover:bg-green-50 hover:text-green-700 transition-colors border-t border-gray-50"
                    >
                      <span className="text-lg">📊</span>
                      <div className="text-left">
                        <p className="font-semibold leading-tight">Excel — Todos ({products.length} itens)</p>
                        <p className="text-xs text-gray-400">Formatado com cores WEG</p>
                      </div>
                    </button>

                    {filtered.length !== products.length && (
                      <>
                        <div className="px-3 py-2 bg-gray-50 border-t border-gray-100">
                          <p className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">Exportar vista atual</p>
                        </div>
                        <button
                          onClick={() => { exportCSV('filtered'); setShowExportMenu(false) }}
                          className="w-full flex items-center gap-2.5 px-4 py-3 text-sm text-gray-700 hover:bg-blue-50 hover:text-blue-700 transition-colors"
                        >
                          <span className="text-lg">📄</span>
                          <div className="text-left">
                            <p className="font-semibold leading-tight">CSV — Filtrado ({filtered.length} itens)</p>
                            <p className="text-xs text-gray-400">Somente itens exibidos</p>
                          </div>
                        </button>
                        <button
                          onClick={() => { exportExcel('filtered'); setShowExportMenu(false) }}
                          className="w-full flex items-center gap-2.5 px-4 py-3 text-sm text-gray-700 hover:bg-blue-50 hover:text-blue-700 transition-colors border-t border-gray-50"
                        >
                          <span className="text-lg">📊</span>
                          <div className="text-left">
                            <p className="font-semibold leading-tight">Excel — Filtrado ({filtered.length} itens)</p>
                            <p className="text-xs text-gray-400">Somente itens exibidos</p>
                          </div>
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>

            <button onClick={handlePrint} className="btn-outline flex items-center gap-1.5 text-sm px-3 py-2">
              <Printer size={14} /> Imprimir
            </button>
            <button
              onClick={async () => {
                if (catalogLoading) { setPublishError('O catálogo ainda está carregando — aguarde e tente de novo.'); return }
                const { count, saved } = syncDefaultPrices()
                setSyncMsg(count > 0
                  ? `${count} preco${count !== 1 ? 's' : ''} atualizado${count !== 1 ? 's' : ''} da tabela oficial`
                  : 'Todos os precos ja estao atualizados')
                setTimeout(() => setSyncMsg(''), 4000)
                if (count > 0) {
                  try { await saved; await autoPublish() }
                  catch (e) { console.error('[syncDefaultPrices]', e); setPublishError('Falha ao salvar — publicação cancelada.') }
                }
              }}
              disabled={catalogLoading}
              className="flex items-center gap-1.5 text-sm px-3 py-2 border border-green-300 text-green-700 rounded-lg hover:bg-green-50 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <RefreshCw size={14} /> Sincronizar precos
            </button>
            <button
              onClick={() => setShowResetConfirm(true)}
              disabled={catalogLoading}
              className="flex items-center gap-1.5 text-sm px-3 py-2 border border-orange-300 text-orange-600 rounded-lg hover:bg-orange-50 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <RefreshCw size={14} /> Restaurar padrao
            </button>
          </div>
        </div>

        <div className="flex items-center gap-4 mt-3 pt-3 border-t border-gray-100 text-xs text-gray-400">
          <span>{filtered.length} produto{filtered.length !== 1 ? 's' : ''} exibido{filtered.length !== 1 ? 's' : ''}</span>
          <span>|</span>
          <span>{products.length} total no catálogo</span>
        </div>
      </div>

      {publishMsg && (
        <div className="bg-green-50 border border-green-200 rounded-xl p-3 mb-4 flex items-center gap-2 text-sm text-green-800">
          <CheckCircle2 size={15} className="text-green-600 shrink-0" />
          {publishMsg}
        </div>
      )}
      {publishError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3 mb-4 flex items-center gap-2 text-sm text-red-700">
          <AlertTriangle size={15} className="shrink-0" />
          Erro ao publicar: {publishError}
        </div>
      )}

      {/* Sync price toast */}
      {syncMsg && (
        <div className="bg-green-50 border border-green-200 rounded-xl p-3 mb-4 flex items-center gap-2 text-sm text-green-800">
          <RefreshCw size={15} className="text-green-600 shrink-0" />
          {syncMsg}
        </div>
      )}

      {/* Reset confirm */}
      {showResetConfirm && (
        <div className="bg-orange-50 border border-orange-200 rounded-xl p-4 mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle size={18} className="text-orange-500" />
            <p className="text-sm text-orange-800 font-medium">
              Restaurar o catálogo vai apagar todas as alterações. Confirmar?
            </p>
          </div>
          <div className="flex gap-2">
            <button onClick={async () => {
              try { await resetToDefaults(); setShowResetConfirm(false); await autoPublish() }
              catch (e) { console.error('[resetToDefaults]', e); setShowResetConfirm(false); setPublishError('Falha ao salvar — publicação cancelada.') }
            }}
              className="bg-orange-500 hover:bg-orange-600 text-white text-sm font-medium px-4 py-1.5 rounded-lg">
              Sim, restaurar
            </button>
            <button onClick={() => setShowResetConfirm(false)}
              className="bg-white border border-orange-200 text-orange-600 text-sm font-medium px-4 py-1.5 rounded-lg">
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* Freight + Discount row */}
      <DescontoCard />
      <CondicoesCard />
      <FreteSection />
      <DisponibilidadeCard />

      {/* Products table */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-100 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Produto / SAP</th>
                <th className="px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Categoria</th>
                <th className="px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Potência</th>
                <th className="px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Preço</th>
                <th className="px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide">Estoque</th>
                <th className="px-3 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wide w-20">Ações</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(product => (
                <ProductRow
                  key={product.id}
                  product={product}
                  onUpdate={updateProduct}
                  onDelete={deleteProduct}
                />
              ))}
            </tbody>
          </table>
        </div>

        {filtered.length === 0 && (
          <div className="py-16 text-center text-gray-400">
            <Search size={32} className="mx-auto mb-3 opacity-30" />
            <p>Nenhum produto encontrado</p>
          </div>
        )}

        <div className="border-t border-gray-100 px-4 py-3 bg-gray-50 flex justify-between items-center text-xs text-gray-500">
          <span>Tabela: {tableInfo.nome}</span>
          <span>{filtered.length} itens — {new Date().toLocaleDateString('pt-BR')}</span>
        </div>
      </div>

      {/* Add product modal */}
      {showAdd && <AddProductModal onAdd={addProduct} onClose={() => setShowAdd(false)} />}

      {/* Import modal */}
      {showImport && (
        <ImportModal
          onClose={() => setShowImport(false)}
          onImport={handleImport}
        />
      )}

      </> /* end Produtos tab */}
    </div>
  )
}

// ─── Main Admin Page ──────────────────────────────────────────────────────────
export default function AdminPage({ onLoadQuote }) {
  return <AdminDashboard onLoadQuote={onLoadQuote} />
}
