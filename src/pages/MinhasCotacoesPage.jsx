import { useState, useMemo, useEffect, useCallback } from 'react'
import kitCompositions from '../data/kitCompositions.json'
import { useAuth } from '../context/AuthContext'
import { useProducts } from '../context/ProductsContext'
import { supabase } from '../lib/supabase'
import { notifyDescontoSolicitado, notifyPrecoTravado } from '../lib/notify'
import { KIT_ROLE, effectiveEstoque } from '../data/products'
import { isNordestePanel } from '../lib/regiao'
import { round2, distributeTotal } from '../lib/money'
import ProposalOutput from '../components/ProposalOutput'
import { proposalFromQuote, proposalFromUnified } from '../lib/proposal'
import { buildUnifiedProposal } from '../lib/unifyQuotes'
import { createTemplateFromQuote } from '../lib/kitTemplates'
import { calcPainelIntegrador } from '../lib/integradorPainel'
import { pathForPage } from '../lib/routing'
import { fmtLocalDate } from '../lib/dates'
import PaymentOptions from '../components/PaymentOptions'
import RevisionCompareModal from '../components/RevisionCompareModal'
import QuotesCompareModal from '../components/QuotesCompareModal'
import ListaNovaModal, { ListaNovaBadge } from '../components/ListaNovaPreview'
import { loadListaInfo, listaDesatualizada } from '../lib/listaPrecos'
import { isUnificada, unificadaAtiva, numerosOrigem, textoFechamento, textoCancelada } from '../lib/unificada'
import { MOTIVOS_PERDA } from '../data/motivosPerda'
import { getProductImage } from '../data/productImages'
import {
  FileText, RefreshCw, Edit3, CheckCircle2, Clock, XCircle,
  Package, ChevronDown, ChevronUp, X, Printer, AlertTriangle,
  Trash2, Check, Shield, Link2, Home,
  Users, Building2, AtSign, Phone as PhoneIcon, Search, LayoutGrid, List,
  BadgePercent, Tag, Lock, MessageCircle, Copy, GitCompare,
  Layers, CheckSquare, Square, Star, TrendingUp, Sun, Zap,
} from 'lucide-react'

// ─── Mini-thumbnail de item da tabela de proposta ─────────────────────────────
// item da tabela `quote_items` é um snapshot achatado (sem `categoria`), então
// a categoria é inferida por palavra-chave no rótulo/nome pra achar a foto real
// certa (módulo, cabo/conector, proteção, estrutura) em vez de cair no ícone.
// Baseado só no rótulo (curto e direto) — evita falso-positivo tipo "kit p/ 4
// módulos" na descrição de uma ESTRUTURA sendo lido como se fosse um módulo.
function guessCategoria(label) {
  const t = (label || '').toLowerCase()
  if (/estrutura|fixação|fixacao/.test(t)) return undefined // getProductImage já resolve via palavra-chave (fixação/trilho/etc.)
  if (/protetor de surto|disjuntor|\bdps\b/.test(t)) return 'Proteção e Acessórios'
  if (/\bcabo\b|conector/.test(t)) return 'Cabos e Conectores'
  if (/módulo|modulo|painel/.test(t)) return 'Módulos Fotovoltaicos'
  return undefined
}

function ItemThumb({ label, produto }) {
  const [err, setErr] = useState(false)
  const nome = `${label || ''} ${produto || ''}`.trim()
  const src = getProductImage({ nome, categoria: guessCategoria(label) })
  if (!src || err) {
    return (
      <div className="w-10 h-10 rounded-lg bg-gray-50 border border-gray-100 flex items-center justify-center text-lg shrink-0">
        📦
      </div>
    )
  }
  return (
    <div className="w-10 h-10 rounded-lg bg-gray-50 border border-gray-100 flex items-center justify-center shrink-0 overflow-hidden">
      <img src={src} alt={nome} className="w-full h-full object-contain p-1" onError={() => setErr(true)} />
    </div>
  )
}

// ─── Shared constants (mirror of KitBuilder) ──────────────────────────────────
const KIT_SAPS = {
  MC4_6MM:     '15848565',
  CABO_CC_PTO: '13677909',
  CABO_CC_VML: '13677908',
  SURGE_CA:    '14827873',
}

const ROOF_TYPES = [
  { key: 'Cerâmico',      label: 'Telha Cerâmica',          emoji: '🧱', hasIsopleta: true  },
  { key: 'Fibromadeira',  label: 'Fibrocimento / Madeira',   emoji: '🪵', hasIsopleta: true  },
  { key: 'Fibrometálico', label: 'Fibrometálico',            emoji: '🔩', hasIsopleta: true  },
  { key: 'Metálico',      label: 'Metálico perfil 55cm',     emoji: '🏗️', hasIsopleta: false },
  { key: 'Zipado',        label: 'Zipado / Termoacústico',    emoji: '⚡', hasIsopleta: false },
  { key: 'Shingle',       label: 'Shingle (asfáltico)',       emoji: '🏘️', hasIsopleta: false },
  { key: 'Laje',          label: 'Laje',                     emoji: '🏢', hasIsopleta: false },
  { key: 'Carport',       label: 'Garagem Solar / Carport',   emoji: '🚗', hasIsopleta: false },
  { key: 'Solo',          label: 'Solo (fixo)',               emoji: '🌱', hasIsopleta: false },
]

const METALICO_PERFIS = [
  { key: 'padrao', label: 'Perfil 55cm',  match: p => p.includes('perfil 55cm') && !p.includes('33mm') },
  { key: 'longo',  label: 'Perfil longo', match: p => p.includes('perfil longo') && !p.includes('33mm') },
]


// round2 vem de ../lib/money agora (era Math.round(v*100)/100 aqui, que sofre
// do erro clássico de ponto flutuante: Math.round(1.005*100)/100 dá 1.00 em
// vez de 1.01 — a versão de lib/money.js, usada pelo Kit Builder, já evitava
// isso; item 25 - separar arquivos grandes).

// ─── Stock helpers ────────────────────────────────────────────────────────────
// isNordestePanel agora vem de src/lib/regiao.js (era uma cópia local
// idêntica à de KitBuilder.jsx — consolidado pra não divergir no futuro).

function getPanelStock(panel, catalogProducts) {
  if (!panel || !catalogProducts?.length) return null
  const cur = catalogProducts.find(p => p.id === panel.id || (panel.codigo && p.codigo === panel.codigo))
  return cur ? effectiveEstoque(cur) : null
}

function findAlternativePanel(panel, freteNome, catalogProducts) {
  if (!panel || !catalogProducts?.length) return null
  const available = catalogProducts.filter(
    p => p.kitRole === KIT_ROLE.PANEL && p.preco &&
    (!p.estoque || p.estoque === 'Disponível') &&
    p.id !== panel.id
  )
  if (!available.length) return null

  const originalIsNordeste = isNordestePanel(panel)
  const freteIsNordeste = /nordeste/i.test(freteNome || '')

  let pool
  if (originalIsNordeste && freteIsNordeste) {
    // CD Nordeste + frete Nordeste → sugerir mais barato CD Nordeste disponível
    pool = available.filter(p => isNordestePanel(p))
  } else {
    // qualquer outro caso → sugerir mais barato não-Nordeste
    pool = available.filter(p => !isNordestePanel(p))
  }

  if (!pool.length) pool = available
  return pool.reduce((min, p) => p.preco < min.preco ? p : min)
}

// Fatores de precificação (mirror de KitBuilder)

const fmt = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const fmtDate = d => d
  ? new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })
  : '—'
const fmtTime = d => d
  ? new Date(d).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  : ''

// Aviso de modelo descontinuado — aparece em cotações antigas (até no
// histórico de revisões) que usaram um item depois substituído no catálogo.
const DISCONTINUED_NOTE = { 'CB.?100': 'Modelo substituído por SBW200 CB115' }
function deprecationNote(produto) {
  if (!produto) return null
  for (const pattern in DISCONTINUED_NOTE) {
    if (new RegExp(`\\b${pattern}\\b`, 'i').test(produto)) return DISCONTINUED_NOTE[pattern]
  }
  return null
}

export const STATUS_STYLE = {
  rascunho:            { label: 'Rascunho',               cls: 'bg-gray-100 text-gray-600',       icon: FileText },
  enviada:             { label: 'Em análise cliente',      cls: 'bg-blue-100 text-blue-700',       icon: Clock },
  em_analise:          { label: 'Em análise cliente',      cls: 'bg-blue-100 text-blue-700',       icon: Clock },
  revisada:            { label: 'Revisada',               cls: 'bg-purple-100 text-purple-600',   icon: RefreshCw },
  aguardando_desconto: { label: 'Aguardando desconto',    cls: 'bg-yellow-100 text-yellow-700',   icon: Clock },
  aprovada:            { label: 'Desconto aprovado',      cls: 'bg-green-100 text-green-700',     icon: CheckCircle2 },
  recusada:            { label: 'Desconto não aprovado',  cls: 'bg-red-100 text-red-600',         icon: XCircle },
  fechado:             { label: 'Kit Fechado',            cls: 'bg-orange-100 text-orange-700',   icon: Package },
  implantado:          { label: 'Pedido Implantando — Aguardando Faturamento', cls: 'bg-indigo-100 text-indigo-700', icon: Package },
  faturado:            { label: 'Pedido Faturado',        cls: 'bg-sky-100 text-sky-700',         icon: Package },
  em_transporte:       { label: 'Em Transporte',          cls: 'bg-emerald-100 text-emerald-700', icon: CheckCircle2 },
  perdida:             { label: 'Proposta Perdida',       cls: 'bg-red-100 text-red-600',         icon: XCircle },
}

function getStatusBorderCls(status) {
  if (status === 'perdida' || status === 'recusada') return 'border-l-red-400'
  if (status === 'implantado')          return 'border-l-emerald-500'
  if (status === 'em_transporte')       return 'border-l-violet-400'
  if (status === 'faturado')            return 'border-l-sky-400'
  if (status === 'fechado')             return 'border-l-orange-400'
  if (status === 'aprovada')            return 'border-l-green-500'
  if (status === 'aguardando_desconto') return 'border-l-amber-400'
  if (status === 'em_analise' || status === 'enviada') return 'border-l-blue-400'
  return 'border-l-gray-300'
}

const STATUS_DOT_COLOR = {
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

function StatusBadge({ status }) {
  const st = STATUS_STYLE[status] || STATUS_STYLE.rascunho
  const Icon = st.icon
  return (
    <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${st.cls}`}>
      <Icon size={11} /> {st.label}
    </span>
  )
}

// (A revisão de cotação é feita no próprio Monte seu Kit — botão
// "Revisar / Alterar kit" abre a cotação lá e salvar vira a próxima Rev.)

// ─── Quote Detail Modal ────────────────────────────────────────────────────────
function QuoteDetailModal({ quote, onClose, onLoadQuote, onStatusChange, onRefresh, onGoToFechados, todasCotacoes = [] }) {
  const isUnif = isUnificada(quote)
  const parteDe = unificadaAtiva(quote, todasCotacoes)
  const items    = quote.quote_items || []
  const kitData  = quote.data || {}
  const revisoes = kitData.revisoes || []
  const { tableInfo, catalogProducts, condicoes } = useProducts()
  const { session, profile, isAdmin } = useAuth()
  // Impressão deve mostrar os dados do DONO da cotação, não de quem
  // está olhando (ex: admin imprimindo a proposta de um cliente).
  const ownerProfile = quote.profiles || profile

  // ── Stock check for the saved panel ──────────────────────────────────────────
  const panelInQuote   = kitData.panel
  const panelStock     = getPanelStock(panelInQuote, catalogProducts)
  const panelEsgotado  = panelStock === 'Esgotado' || panelStock === 'Sem estoque'
  const alternativePanel = panelEsgotado
    ? findAlternativePanel(panelInQuote, quote.frete_nome, catalogProducts)
    : null
  // Estoque atual do panel pelo catálogo (para print)
  const catalogPanel     = catalogProducts?.find(p => panelInQuote && (p.id === panelInQuote.id || (panelInQuote.codigo && p.codigo === panelInQuote.codigo)))
  const panelEstoqueAtual  = catalogPanel ? effectiveEstoque(catalogPanel) : effectiveEstoque(panelInQuote)
  const panelPrevisaoAtual = panelEstoqueAtual === 'Previsão' ? (catalogPanel?.estoque_previsao || panelInQuote?.estoque_previsao || null) : null

  // Build structure composition (mirrors KitBuilder logic)
  const structureComposition = useMemo(() => {
    const kitsToExpand = [
      kitData.wantsEstrutura && kitData.estruturaKit && (kitData.estruturaQty || 0) > 0
        ? { kit: kitData.estruturaKit, qty: kitData.estruturaQty } : null,
      kitData.wantsEstrutura && kitData.estruturaKit3 && (kitData.estruturaQty3 || 0) > 0
        ? { kit: kitData.estruturaKit3, qty: kitData.estruturaQty3 } : null,
    ].filter(Boolean)
    if (!kitsToExpand.length) return []
    const merged = {}
    kitsToExpand.forEach(({ kit, qty }) => {
      const comps = kitCompositions[kit.codigo] || []
      comps.forEach(c => {
        const totalQty = c.qty * qty
        if (merged[c.sap]) merged[c.sap].qty += totalQty
        else merged[c.sap] = { sap: c.sap, descricao: c.descricao, qty: totalQty }
      })
    })
    return Object.values(merged)
  }, [kitData])

  const [confirmAction, setConfirmAction] = useState(null) // 'fechar' | 'rejeitar'
  const [processing, setProcessing]       = useState(false)
  const [done, setDone]                   = useState(null)  // 'fechar' | 'rejeitar'
  const [showRevHistory, setShowRevHistory] = useState(false)
  const [linkCopied, setLinkCopied] = useState(false) // item 44
  // Salvar como modelo (item 41)
  const [showSaveTemplate, setShowSaveTemplate] = useState(false)
  const [templateNome, setTemplateNome]         = useState('')
  const [savingTemplate, setSavingTemplate]     = useState(false)
  const [templateError, setTemplateError]       = useState('')
  const [templateSaved, setTemplateSaved]       = useState(false)
  // Revisar / Alterar kit: abre a cotação no próprio Monte seu Kit (mesmas
  // regras e resumo); ao salvar lá, vira a próxima revisão desta cotação.
  // panelOverride: "Usar este módulo" (sugestão quando o módulo esgotou).
  const abrirRevisao = (panelOverride = null) => {
    // frete salvo na cotação (kit_data antigo não guardava) — revisão abre com ele
    const kd = { ...(quote.data || {}), freteNome: quote.frete_nome || quote.data?.freteNome || null }
    if (panelOverride) {
      const alvoKwp = parseFloat(kd.kwpDesejado || quote.kwp || 0)
      kd.panel = panelOverride
      if (alvoKwp > 0 && panelOverride.potencia) kd.panelQty = Math.ceil((alvoKwp * 1000) / panelOverride.potencia)
    }
    onLoadQuote?.({ quoteData: kd, savedId: quote.id })
    onClose()
  }
  const [successData, setSuccessData]     = useState(null)
  const [countdown, setCountdown]         = useState(4)
  const [proposalOut, setProposalOut]     = useState(null) // { mode: 'print'|'share', revision? }

  // Discount request (client-side)
  const [showDiscountModal, setShowDiscountModal] = useState(false)
  const [discountMotivo, setDiscountMotivo]       = useState('')
  const [discountSending, setDiscountSending]     = useState(false)
  const [discountSent, setDiscountSent]           = useState(false)
  const [discountError, setDiscountError]         = useState('')

  const handleRequestDiscount = async () => {
    if (!discountMotivo.trim() || discountSending) return
    setDiscountSending(true)
    setDiscountError('')
    // supabase-js não lança exceção em erro de banco/RLS — resolve a promise
    // com { error }. Precisa checar explicitamente, senão a tela mostrava
    // "solicitação enviada" mesmo com o UPDATE falhando no banco.
    const { error } = await supabase.from('quotes').update({
      status: 'aguardando_desconto',
      desconto_motivo: discountMotivo.trim(),
    }).eq('id', quote.id)
    if (error) {
      console.error('[handleRequestDiscount]', error)
      setDiscountError(error.message || 'Erro ao enviar solicitação. Tente novamente.')
      setDiscountSending(false)
      return
    }
    setDiscountSent(true)
    onStatusChange?.(quote.id, 'aguardando_desconto')
    onRefresh?.(true)

    // Notifica admin sobre a solicitação e confirma o envio ao cliente (silencioso)
    notifyDescontoSolicitado({ quoteId: quote.id })
    setDiscountSending(false)
  }

  // Auto-close after success
  useEffect(() => {
    if (!successData) return
    if (countdown <= 0) { onRefresh?.(); onClose(); return }
    const id = setTimeout(() => setCountdown(c => c - 1), 1000)
    return () => clearTimeout(id)
  }, [successData, countdown]) // eslint-disable-line react-hooks/exhaustive-deps


  const totalBase = quote.frete_pct && quote.frete_pct > 1
    ? (quote.total_final / quote.frete_pct)
    : quote.total_final
  const freteAmt = (quote.total_final || 0) - (totalBase || 0)
  const ajusteAmt = (quote.subtotal || 0) - (totalBase || 0)
  // Fator único (ajustes + desconto + frete) pra distribuir o preço final por item,
  // já que o preço de tabela por item não reflete o desconto sozinho.
  const priceRatio = quote.subtotal ? (quote.total_final || 0) / quote.subtotal : 1
  // Total de cada linha com o resíduo de arredondamento jogado na última —
  // sem isso, a soma das linhas (cada uma arredondada separadamente) podia
  // ficar 1-2 centavos diferente do "Total do Kit" exibido logo abaixo.
  const itemTotaisDistribuidos = distributeTotal(
    items.map(it => it.total ? it.total * priceRatio : null),
    quote.total_final || 0
  )

  const isClosed = ['fechado', 'faturado', 'em_transporte', 'implantado', 'perdida'].includes(quote.status)
  const [motivoPerda, setMotivoPerda] = useState('')

  const handleAction = async (type) => {
    setProcessing(true)
    const newStatus = type === 'fechar' ? 'fechado' : 'perdida'
    const { error } = await supabase
      .from('quotes')
      .update(newStatus === 'perdida'
        ? { status: newStatus, motivo_perda: motivoPerda || 'outro' }
        : { status: newStatus }
      )
      .eq('id', quote.id)
    setProcessing(false)
    if (error) {
      alert(`Erro ao atualizar o kit: ${error.message}`)
      setConfirmAction(null)
      return
    }
    onStatusChange(quote.id, newStatus)
    await onRefresh?.(true)
    setDone(type)
    setConfirmAction(null)
  }

  const handlePrint = () => setProposalOut({ mode: 'print' })
  const handlePrintRevision = (r) => setProposalOut({ mode: 'print', revision: r })

  // ── Confirmation overlay ──
  if (confirmAction) {
    const isFechar = confirmAction === 'fechar'
    return (
      <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6">
          <div className="flex items-start gap-3 mb-5">
            <div className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${isFechar ? 'bg-orange-100' : 'bg-red-100'}`}>
              {isFechar ? <Package size={22} className="text-orange-500" /> : <XCircle size={22} className="text-red-500" />}
            </div>
            <div>
              <h3 className="font-bold text-gray-900 text-lg mb-1">
                {isFechar ? 'Fechar kit e solicitar implantação?' : 'Rejeitar proposta?'}
              </h3>
              <p className="text-gray-500 text-sm">
                {isFechar
                  ? 'O time de implementação será notificado. Após fechamento o kit não poderá ser editado.'
                  : 'A proposta será marcada como perdida. Esta ação não pode ser desfeita.'}
              </p>
              {isFechar && isUnif && (
                <p className="mt-2 text-sm font-semibold text-violet-800 bg-violet-50 border border-violet-200 rounded-lg px-3 py-2">
                  Esta é a proposta unificada: {numerosOrigem(quote).join(' e ')} também serão fechadas juntas.
                </p>
              )}
              {isFechar && !isUnif && parteDe && (
                <p className="mt-2 text-sm font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  Esta cotação faz parte da proposta unificada {parteDe.numero}. Fechar só esta cancela a {parteDe.numero}.
                  Para fechar tudo junto, feche a {parteDe.numero}.
                </p>
              )}
            </div>
          </div>
          {!isFechar && (
            <div className="mb-5">
              <label className="block text-xs font-medium text-gray-600 mb-1">Motivo da perda</label>
              <select
                value={motivoPerda}
                onChange={e => setMotivoPerda(e.target.value)}
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
              >
                <option value="">Selecione…</option>
                {MOTIVOS_PERDA.map(m => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
          )}
          <div className="flex gap-3">
            <button
              onClick={() => handleAction(confirmAction)}
              disabled={processing || (!isFechar && !motivoPerda)}
              className={`flex-1 font-semibold py-2.5 rounded-xl text-white text-sm flex items-center justify-center gap-2 disabled:opacity-50 ${isFechar ? 'bg-orange-500 hover:bg-orange-600' : 'bg-red-500 hover:bg-red-600'}`}
            >
              {processing
                ? <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> Processando…</>
                : isFechar ? <><Check size={15} /> Sim, fechar kit</> : <><XCircle size={15} /> Sim, rejeitar</>}
            </button>
            <button
              onClick={() => { setConfirmAction(null); setMotivoPerda('') }}
              className="flex-1 border-2 border-gray-200 text-gray-600 font-semibold py-2.5 rounded-xl text-sm hover:border-gray-300"
            >
              Cancelar
            </button>
          </div>
        </div>
      </div>
    )
  }

  // ── Success overlay ──
  if (done) {
    const isFechar = done === 'fechar'
    return (
      <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-8 text-center">
          <div className={`w-20 h-20 rounded-full flex items-center justify-center mx-auto mb-4 ${isFechar ? 'bg-orange-100' : 'bg-red-100'}`}>
            {isFechar
              ? <Package size={36} className="text-orange-500" />
              : <XCircle size={36} className="text-red-500" />}
          </div>
          <h3 className="text-xl font-bold text-gray-900 mb-2">
            {isFechar ? 'Kit solicitado para implantação!' : 'Proposta marcada como perdida'}
          </h3>
          <p className="text-gray-500 text-sm mb-6">
            {isFechar
              ? 'Nossa equipe recebeu a solicitação e entrará em contato para confirmar a implantação.'
              : 'A proposta foi arquivada como perdida.'}
          </p>
          {isFechar ? (
            <button
              onClick={() => { onGoToFechados?.() }}
              className="w-full bg-orange-500 hover:bg-orange-600 text-white font-semibold py-3 rounded-xl text-sm flex items-center justify-center gap-2"
            >
              <Package size={16} /> Ver Kits Fechados →
            </button>
          ) : (
            <button onClick={onClose} className="btn-primary px-8 py-3">Fechar</button>
          )}
        </div>
      </div>
    )
  }

  // ── Edit-success overlay ──
  if (successData) {
    const sd = successData
    const invLines = Array.isArray(sd.inverters)
      ? sd.inverters.map(i => `${i.inverter?.modelo || i.inverter?.nome || '—'} × ${i.qty}`)
      : sd.inverter
        ? [`${sd.inverter.modelo || sd.inverter.nome || '—'} × ${sd.inverterQty || 1}`]
        : []
    const numOrc = kitData.numero_orcamento || quote.id.slice(0, 8).toUpperCase()
    return (
      <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-8 flex flex-col items-center text-center gap-4">
          {/* Icon */}
          <div className="w-20 h-20 rounded-full bg-green-100 flex items-center justify-center">
            <CheckCircle2 size={40} className="text-green-500" />
          </div>
          <div>
            <h3 className="text-xl font-bold text-gray-900 mb-0.5">Kit atualizado!</h3>
            <p className="text-xs text-gray-400">Cotação {numOrc} · componentes salvos</p>
          </div>

          {/* Kit summary card */}
          <div className="w-full bg-gray-50 rounded-xl border border-gray-200 divide-y divide-gray-100 text-left text-sm">
            {/* Panel */}
            {sd.panel && (
              <div className="px-4 py-3 flex items-center gap-3">
                <span className="text-lg">☀️</span>
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-gray-800 truncate">{sd.panel.modelo || sd.panel.nome}</p>
                  <p className="text-xs text-gray-400">{sd.panel.potencia} Wp × {sd.panelQty} un = {((sd.panelQty * sd.panel.potencia) / 1000).toFixed(2)} kWp</p>
                </div>
              </div>
            )}
            {/* Inverters */}
            {invLines.map((line, i) => (
              <div key={i} className="px-4 py-3 flex items-center gap-3">
                <span className="text-lg">⚡</span>
                <p className="font-semibold text-gray-800 truncate">{line}</p>
              </div>
            ))}
            {/* Accessories summary */}
            {(sd.mc4Qty > 0 || sd.cablePosMeters > 0 || sd.inclSurgeCA || sd.inclBreaker) && (
              <div className="px-4 py-3 flex items-center gap-3">
                <span className="text-lg">🔧</span>
                <p className="text-xs text-gray-600">
                  {[
                    sd.mc4Qty > 0 && `MC4 × ${sd.mc4Qty}`,
                    sd.cablePosMeters > 0 && `Cabo CC ${sd.cablePosMeters}m`,
                    sd.inclSurgeCA && `Surto CA × ${sd.surgeACQty}`,
                    sd.inclBreaker && `Disjuntor × ${sd.breakerQty}`,
                  ].filter(Boolean).join(' · ')}
                </p>
              </div>
            )}
            {/* Structure */}
            {sd.wantsEstrutura && sd.estruturaRoofType && (
              <div className="px-4 py-3 flex items-center gap-3">
                <span className="text-lg">🏗️</span>
                <p className="text-xs text-gray-600">
                  {ROOF_TYPES.find(r => r.key === sd.estruturaRoofType)?.label || sd.estruturaRoofType}
                  {sd.estruturaKit && ` · ${sd.estruturaKit.nome}`}
                </p>
              </div>
            )}
          </div>

          {/* Countdown */}
          <p className="text-xs text-gray-400">Voltando às cotações em <strong>{countdown}s</strong>…</p>
          <button
            onClick={() => { onRefresh?.(); onClose() }}
            className="w-full bg-weg-blue text-white font-semibold py-3 rounded-xl text-sm hover:bg-weg-blue/90"
          >
            Ver cotações agora →
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
    {/* Proposta (layout de design/): imprimir, imprimir revisão ou PDF pro WhatsApp */}
    {proposalOut && (
      <ProposalOutput
        proposal={proposalFromQuote(quote, { ownerProfile, tableInfo, condicoes, revision: proposalOut.revision })}
        mode={proposalOut.mode}
        phone={ownerProfile?.telefone}
        nome={isAdmin && kitData.clienteCadastrado !== false ? (ownerProfile?.nome || '') : (kitData.clienteNome || '')}
        link={isAdmin && kitData.clienteCadastrado !== false ? `${window.location.origin}${pathForPage('cotacoes', quote.id)}` : ''}
        onClose={() => setProposalOut(null)}
      />
    )}

    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[92vh] overflow-y-auto">

        {/* Screen header */}
        <div className="sticky top-0 bg-weg-blue text-white px-6 py-4 flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap mb-1">
              {kitData.numero_orcamento && (
                <span className="font-mono font-bold text-lg">{kitData.numero_orcamento}</span>
              )}
              {(kitData.revisao || 0) > 0 && (
                <span className="bg-white/20 text-xs font-semibold px-2 py-0.5 rounded-full">Rev. {kitData.revisao}</span>
              )}
            </div>
            <p className="text-white/80 text-sm">{quote.nome_projeto}</p>
            {kitData.clienteNome && (
              <p className="text-white/60 text-xs">Referência: {kitData.clienteNome}</p>
            )}
            {kitData.criadoPorAdmin && (
              <p className="text-white/60 text-[11px] mt-0.5">
                Cotação feita por {kitData.criadoPorAdminNome || 'equipe'} — Interno Ernaniff
                {!kitData.clienteCadastrado && ' (cliente sem cadastro)'}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <StatusBadge status={quote.status} />
            <button onClick={onClose} className="print:hidden p-1.5 rounded-lg hover:bg-white/20">
              <X size={20} />
            </button>
          </div>
        </div>

        <div className="p-6 space-y-6">
          {(<>

          {/* Aviso de vencimento proativo (item 31) — avisa 1 dia ANTES de vencer;
              só o admin revalida (requote_quote é admin-only), então aqui é
              informativo, convidando o cliente a chamar a Ernaniff. */}
          {!isClosed && !quote.price_locked && (() => {
            const amanha = new Date(); amanha.setHours(0, 0, 0, 0); amanha.setDate(amanha.getDate() + 1)
            const depoisDeAmanha = new Date(amanha); depoisDeAmanha.setDate(depoisDeAmanha.getDate() + 1)
            const venceAmanha = quote.valid_until && new Date(quote.valid_until) >= amanha && new Date(quote.valid_until) < depoisDeAmanha
            if (!venceAmanha) return null
            return (
              <div className="border rounded-xl p-4 flex items-start gap-2 bg-orange-50 border-orange-200">
                <Clock size={16} className="shrink-0 mt-0.5 text-orange-500" />
                <div>
                  <p className="font-bold text-sm text-orange-800">Sua cotação vence amanhã!</p>
                  <p className="text-xs mt-0.5 text-orange-700">Quer revalidar? Fale com a gente pelo WhatsApp (botão acima) antes que os preços mudem.</p>
                </div>
              </div>
            )
          })()}

          {/* Aviso de cotação vencida — preços serão atualizados pela lista vigente ao salvar */}
          {!isClosed && quote.valid_until && new Date(quote.valid_until) < new Date() && (
            <div className={`border rounded-xl p-4 flex items-start gap-2 ${quote.price_locked ? 'bg-blue-50 border-blue-200' : 'bg-amber-50 border-amber-200'}`}>
              <AlertTriangle size={16} className={`shrink-0 mt-0.5 ${quote.price_locked ? 'text-blue-500' : 'text-amber-500'}`} />
              <div>
                <p className={`font-bold text-sm ${quote.price_locked ? 'text-blue-800' : 'text-amber-800'}`}>
                  Cotação vencida ({fmtLocalDate(quote.valid_until)})
                </p>
                <p className={`text-xs mt-0.5 ${quote.price_locked ? 'text-blue-700' : 'text-amber-700'}`}>
                  {quote.price_locked
                    ? 'O administrador travou o preço desta cotação — ela mantém os valores da lista anterior.'
                    : 'Os preços podem ter mudado. Ao salvar qualquer alteração, os itens serão recalculados pela lista de preços vigente.'}
                </p>
              </div>
            </div>
          )}

          {/* Aviso de módulo esgotado */}
          {panelEsgotado && panelInQuote && (
            <div className="bg-red-50 border border-red-200 rounded-xl p-4 space-y-3">
              <div className="flex items-start gap-2">
                <AlertTriangle size={16} className="shrink-0 text-red-500 mt-0.5" />
                <div>
                  <p className="font-bold text-red-800 text-sm">Módulo esgotado</p>
                  <p className="text-xs text-red-700 mt-0.5">
                    O módulo <strong>{panelInQuote.nome}</strong> ({panelInQuote.potencia} Wp)
                    desta cotação está sem estoque no momento.
                  </p>
                </div>
              </div>
              {alternativePanel && !isClosed && (
                <div className="bg-white rounded-lg border border-red-100 px-3 py-2.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-gray-800 truncate">
                      Sugestão: {alternativePanel.nome}
                    </p>
                    <p className="text-[11px] text-gray-400">
                      {alternativePanel.potencia} Wp · {fmt(alternativePanel.preco)}/un
                      {isNordestePanel(alternativePanel) && ' · CD Nordeste'}
                    </p>
                  </div>
                  <button
                    onClick={() => abrirRevisao(alternativePanel)}
                    className="shrink-0 bg-red-500 hover:bg-red-600 text-white text-xs font-semibold px-3 py-2 rounded-lg"
                  >
                    Usar este módulo
                  </button>
                </div>
              )}
              {!alternativePanel && !isClosed && (
                <p className="text-xs text-red-600 pl-6">
                  Nenhum módulo alternativo disponível no momento.
                </p>
              )}
            </div>
          )}

          {/* Kit items table */}
          <div>
            <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2 flex items-center gap-2">
              <Package size={13} /> Composição do kit
            </h4>
            <div className="rounded-xl border border-gray-200 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <th className="text-left px-4 py-2.5 font-semibold text-gray-500 text-xs">Item</th>
                    <th className="text-left px-4 py-2.5 font-semibold text-gray-500 text-xs hidden sm:table-cell print:table-cell">Produto / SAP</th>
                    <th className="text-center px-3 py-2.5 font-semibold text-gray-500 text-xs">Qtd</th>
                    <th className="text-right px-3 py-2.5 font-semibold text-gray-500 text-xs">Unitário</th>
                    <th className="text-right px-4 py-2.5 font-semibold text-gray-500 text-xs">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {items.length === 0 ? (
                    <tr><td colSpan={5} className="text-center py-6 text-gray-400 text-xs">Nenhum item registrado</td></tr>
                  ) : items.map((item, i) => (
                    <tr key={i} className="border-b border-gray-50 last:border-0 hover:bg-gray-50/50">
                      <td className="px-4 py-2.5 font-medium text-gray-800 text-xs">{item.label}</td>
                      <td className="px-4 py-2.5 text-gray-500 text-xs hidden sm:table-cell print:table-cell">
                        <div className="truncate max-w-[200px]">{item.produto}</div>
                        <div className="font-mono text-gray-400">{item.codigo_sap}</div>
                      </td>
                      <td className="px-3 py-2.5 text-center font-bold text-gray-700 text-xs">{item.qty} {item.unit}</td>
                      <td className="px-3 py-2.5 text-right text-gray-500 text-xs">{fmt(item.preco_unit)}</td>
                      <td className="px-4 py-2.5 text-right font-bold text-gray-800 text-xs">{fmt(item.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Structure composition — mirrors KitBuilder section */}
          {structureComposition.length > 0 && (
            <div className="border border-gray-200 rounded-xl overflow-hidden">
              <div className="px-4 py-3 bg-gray-50 border-b border-gray-200">
                <p className="text-xs font-bold text-gray-600 uppercase tracking-widest">Composição da Estrutura de Fixação</p>
                {kitData.estruturaKit && <p className="text-xs text-gray-400 mt-0.5">
                  {kitData.estruturaKit && <span className="mr-3">Kit 4 mod: {kitData.estruturaKit.nome}</span>}
                  {kitData.estruturaKit3 && <span>Kit 3 mod: {kitData.estruturaKit3.nome}</span>}
                </p>}
              </div>
              <table className="w-full">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <th className="px-4 py-2 text-left text-xs font-semibold text-gray-400 uppercase w-8">#</th>
                    <th className="px-4 py-2 text-left text-xs font-semibold text-gray-400 uppercase">Componente</th>
                    <th className="px-4 py-2 text-left text-xs font-mono font-semibold text-gray-400 uppercase">SAP</th>
                    <th className="px-4 py-2 text-center text-xs font-semibold text-gray-400 uppercase">Qtd</th>
                  </tr>
                </thead>
                <tbody>
                  {structureComposition.map((comp, idx) => (
                    <tr key={comp.sap} className={`border-b border-gray-100 ${idx % 2 === 0 ? 'bg-white' : 'bg-gray-50/50'}`}>
                      <td className="px-4 py-2.5 text-xs text-gray-400">{idx + 1}</td>
                      <td className="px-4 py-2.5">
                        <p className="text-sm font-semibold text-gray-800">{comp.descricao}</p>
                      </td>
                      <td className="px-4 py-2.5 text-xs font-mono text-gray-400">{comp.sap}</td>
                      <td className="px-4 py-2.5 text-center">
                        <span className="bg-blue-50 text-blue-700 rounded-lg px-3 py-1 text-sm font-bold">{comp.qty} un</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Proposta unificada: o que ela reúne / de qual faz parte / como fechou */}
          {(isUnif || parteDe || textoFechamento(quote) || textoCancelada(quote)) && (
            <div className="rounded-xl border border-violet-200 bg-violet-50 px-4 py-3 text-sm text-violet-900 space-y-1">
              {isUnif && <p><strong>Proposta unificada</strong> — reúne {numerosOrigem(quote).join(' + ')}. Fechar esta fecha todas juntas. Para alterar algum kit, revise a cotação de origem e unifique de novo.</p>}
              {!isUnif && parteDe && <p>Faz parte da proposta unificada <strong>{parteDe.numero}</strong>.</p>}
              {textoFechamento(quote) && <p className="font-semibold">✔ {textoFechamento(quote)}</p>}
              {textoCancelada(quote) && <p className="font-semibold text-red-700">{textoCancelada(quote)}</p>}
            </div>
          )}

          {/* Financial summary */}
          {(() => {
            const hasApprovedDiscount = !isAdmin && quote.status === 'aprovada' && (quote.desconto_pct || 0) > 0
            // total_antes_desconto é salvo pelo admin ao aprovar; total_final já é o valor com desconto
            const totalOriginal = hasApprovedDiscount
              ? (quote.data?.total_antes_desconto || null)
              : null
            return (
              <div className={`rounded-xl p-4 space-y-2 ${hasApprovedDiscount ? 'bg-green-50 border border-green-200' : 'bg-gray-50'}`}>
                {isAdmin && (
                  <div className="flex justify-between text-sm text-gray-500">
                    <span>Valor de tabela (bruto)</span>
                    <span className="font-medium">{fmt(quote.subtotal)}</span>
                  </div>
                )}
                {isAdmin && quote.desconto_pct > 0 && (
                  <div className="flex justify-between text-sm text-green-600">
                    <span>Desconto comercial ({quote.desconto_pct}%)</span>
                    <span className="font-medium">−{fmt((quote.subtotal || 0) * (quote.desconto_pct / 100))}</span>
                  </div>
                )}
                {isAdmin && freteAmt > 0 && (
                  <div className="flex justify-between text-sm text-gray-500">
                    <span>Frete — {quote.frete_nome}</span>
                    <span className="font-medium">+{fmt(freteAmt)}</span>
                  </div>
                )}
                {isAdmin && freteAmt === 0 && quote.frete_nome && (
                  <div className="flex justify-between text-sm text-gray-400">
                    <span>Frete — {quote.frete_nome}</span>
                    <span className="text-green-600 font-medium">Incluso (FOB)</span>
                  </div>
                )}

                {/* Cliente: desconto aprovado — mostra os dois valores */}
                {hasApprovedDiscount ? (
                  <>
                    {totalOriginal != null && (
                      <div className="flex justify-between text-sm text-gray-500">
                        <span>Valor cotado (com desconto comercial)</span>
                        <span className="font-medium line-through text-gray-400">{fmt(totalOriginal)}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-sm text-green-700 font-semibold">
                      <span className="flex items-center gap-1">
                        <Tag size={13} /> Desconto aprovado
                      </span>
                      <span>−{fmt(totalOriginal != null ? totalOriginal * quote.desconto_pct / 100 : 0)}</span>
                    </div>
                    <div className="border-t border-green-200 pt-2 flex justify-between font-extrabold text-green-800">
                      <span className="flex items-center gap-1.5"><CheckCircle2 size={15} /> Total com desconto aprovado</span>
                      <span className="text-xl">{fmt(quote.total_final)}</span>
                    </div>
                    {quote.desconto_resposta && !/\d+%/.test(quote.desconto_resposta) && (
                      <p className="text-xs text-green-700 pt-1 border-t border-green-200">{quote.desconto_resposta}</p>
                    )}
                  </>
                ) : (
                  <div className={`${isAdmin ? 'border-t border-gray-200 pt-2' : ''} flex justify-between font-extrabold text-gray-900`}>
                    <span>Total Final</span>
                    <span className="text-weg-blue text-lg">{fmt(quote.total_final)}</span>
                  </div>
                )}
              </div>
            )
          })()}

          {/* Aguardando desconto — banner para cliente */}
          {!isAdmin && quote.status === 'aguardando_desconto' && (
            <div className="rounded-xl p-4 bg-yellow-50 border border-yellow-200 flex items-start gap-3 text-sm text-yellow-800">
              <Clock size={16} className="shrink-0 mt-0.5 text-yellow-500" />
              <div>
                <p className="font-semibold">Solicitação de desconto enviada</p>
                <p className="text-xs mt-0.5 text-yellow-700">Aguardando análise do administrador. Você será notificado assim que houver resposta.</p>
              </div>
            </div>
          )}

          {/* Desconto recusado */}
          {!isAdmin && quote.desconto_resposta && quote.status !== 'aprovada' && quote.status !== 'aguardando_desconto' && (
            <div className="rounded-xl p-4 bg-gray-50 border border-gray-200 text-sm text-gray-600">
              <p className="font-semibold mb-0.5 flex items-center gap-1.5"><XCircle size={14} className="text-red-400" /> Resposta do administrador</p>
              <p className="text-xs">{quote.desconto_resposta}</p>
            </div>
          )}

          {/* Implantation confirmation */}
          {quote.status === 'implantado' && (
            <div className="rounded-xl p-4 bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm flex items-start gap-3">
              <CheckCircle2 size={20} className="shrink-0 text-emerald-600 mt-0.5" />
              <div>
                <p className="font-bold mb-0.5">Implantação confirmada!</p>
                <p className="text-xs">O kit foi confirmado pelo time técnico e está em processo de implantação.</p>
              </div>
            </div>
          )}

          {/* Actions */}
          <div className="print:hidden border-t border-gray-100 pt-4 flex flex-wrap gap-2 justify-end">
            {/* PDF */}
            <button
              onClick={handlePrint}
              className="flex items-center gap-1.5 text-sm text-gray-600 border border-gray-200 hover:border-gray-300 bg-white px-4 py-2 rounded-xl font-semibold"
            >
              <Printer size={15} /> Imprimir / PDF
            </button>

            {/* WhatsApp — gera o PDF da proposta e compartilha (celular: anexado; PC: baixa + abre a conversa) */}
            <button
              onClick={() => setProposalOut({ mode: 'share' })}
              title="Gera o PDF da proposta e envia pelo WhatsApp"
              className="flex items-center gap-1.5 text-sm text-green-700 border border-green-300 hover:border-green-400 bg-green-50 px-4 py-2 rounded-xl font-semibold"
            >
              <MessageCircle size={15} /> Enviar por WhatsApp
            </button>

            {/* Duplicar — mesmo kit (módulos/inversor/baterias/acessórios), pra outro
                cliente ou outra potência. Abre o Monte seu Kit como cotação NOVA
                (sem numero_orcamento/revisão/dados do cliente antigo). */}
            {onLoadQuote && !isUnif && (
              <button
                onClick={() => {
                  onLoadQuote({
                    quoteData: {
                      ...kitData,
                      numero_orcamento: undefined,
                      revisao: 0,
                      revisoes: [],
                      clienteNome: '',
                      clienteCidade: '',
                      clienteUF: '',
                    },
                    savedId: undefined,
                  })
                  onClose()
                }}
                title="Monta uma cotação nova com o mesmo kit — pra outro cliente ou outra potência"
                className="flex items-center gap-1.5 text-sm text-weg-blue border border-blue-200 hover:border-blue-300 bg-blue-50 px-4 py-2 rounded-xl font-semibold"
              >
                <Copy size={15} /> Duplicar cotação
              </button>
            )}

            {/* Copiar link direto desta cotação (item 44) */}
            <button
              onClick={async () => {
                const url = `${window.location.origin}${pathForPage('cotacoes', quote.id)}`
                try {
                  await navigator.clipboard.writeText(url)
                } catch {
                  window.prompt('Copie o link da cotação:', url)
                }
                setLinkCopied(true)
                setTimeout(() => setLinkCopied(false), 2500)
              }}
              title="Copia um link direto pra esta cotação"
              className="flex items-center gap-1.5 text-sm text-gray-600 border border-gray-300 hover:border-gray-400 bg-gray-50 px-4 py-2 rounded-xl font-semibold"
            >
              {linkCopied ? <><Check size={15} className="text-green-600" /> Link copiado!</> : <><Link2 size={15} /> Copiar link</>}
            </button>

            {/* Salvar como modelo (item 41) — vira um atalho reutilizável em
                "Modelos prontos" no Monte seu Kit, sanitizado (sem dado
                pessoal deste cliente). Modelo de admin fica visível pra
                todo mundo; de cliente, só pra ele mesmo. */}
            {!isUnif && <button
              onClick={() => { setShowSaveTemplate(true); setTemplateNome(''); setTemplateError(''); setTemplateSaved(false) }}
              title="Salva este kit como modelo reutilizável no Monte seu Kit"
              className="flex items-center gap-1.5 text-sm text-amber-700 border border-amber-300 hover:border-amber-400 bg-amber-50 px-4 py-2 rounded-xl font-semibold"
            >
              <Star size={15} /> Salvar como modelo
            </button>}

            {/* Solicitar desconto — só para cliente, cotação ativa sem desconto já pendente/aprovado */}
            {!isAdmin && !isUnif && !isClosed && !['aguardando_desconto', 'aprovada'].includes(quote.status) && (
              <button
                onClick={() => { setShowDiscountModal(true); setDiscountSent(false); setDiscountMotivo('') }}
                className="flex items-center gap-1.5 text-sm text-amber-600 border-2 border-amber-400 bg-amber-50 hover:bg-amber-100 px-4 py-2 rounded-xl font-semibold"
              >
                <BadgePercent size={15} /> Solicitar desconto
              </button>
            )}

            {/* Enquanto aguarda resposta do desconto, cliente não pode alterar/rejeitar/fechar o kit */}
            {!isClosed && (isAdmin || quote.status !== 'aguardando_desconto') && (
              <>
                {/* Revisar — unificada não se edita (revise as cotações de origem e unifique de novo) */}
                {!isUnif && <button
                  onClick={() => abrirRevisao()}
                  className="flex items-center gap-1.5 text-sm text-weg-blue border border-weg-blue/30 bg-weg-blue/5 hover:bg-weg-blue/10 px-4 py-2 rounded-xl font-semibold"
                >
                  <Edit3 size={15} /> Revisar / Alterar kit
                </button>}

                {/* Rejeitar */}
                <button
                  onClick={() => setConfirmAction('rejeitar')}
                  className="flex items-center gap-1.5 text-sm text-red-600 border border-red-200 bg-red-50 hover:bg-red-100 px-4 py-2 rounded-xl font-semibold"
                >
                  <XCircle size={15} /> Rejeitar proposta
                </button>

                {/* Fechar Kit */}
                <button
                  onClick={() => setConfirmAction('fechar')}
                  className="flex items-center gap-1.5 text-sm text-white bg-orange-500 hover:bg-orange-600 px-4 py-2 rounded-xl font-semibold"
                >
                  <Check size={15} /> Fechar kit
                </button>
              </>
            )}
          </div>

          {/* ── Modal: Solicitar Desconto ── */}
          {showDiscountModal && (
            <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[200] flex items-center justify-center p-4">
              <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden">
                {discountSent ? (
                  <>
                    <div className="bg-green-600 text-white px-5 py-4 flex items-center gap-3">
                      <CheckCircle2 size={20} className="shrink-0" />
                      <div>
                        <p className="font-bold text-base">Solicitação enviada!</p>
                        <p className="text-xs text-green-100 mt-0.5">{quote.nome_projeto || `Kit ${quote.kwp} kWp`}</p>
                      </div>
                    </div>
                    <div className="p-5 space-y-4">
                      <p className="text-sm text-gray-700">
                        O administrador irá analisar e responder em breve.
                      </p>
                      <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800">
                        Este kit fica bloqueado (sem alterar, rejeitar ou fechar) até a resposta do administrador.
                        Uma nova solicitação de desconto só poderá ser feita depois disso.
                      </div>
                      <button
                        onClick={() => setShowDiscountModal(false)}
                        className="w-full py-2.5 rounded-xl bg-green-600 text-white text-sm font-bold hover:bg-green-700 transition-colors"
                      >
                        Entendi
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="bg-amber-500 text-white px-5 py-4 flex items-center gap-3">
                      <BadgePercent size={20} className="shrink-0" />
                      <div>
                        <p className="font-bold text-base">Solicitar Desconto</p>
                        <p className="text-xs text-amber-100 mt-0.5">{quote.nome_projeto || `Kit ${quote.kwp} kWp`}</p>
                      </div>
                    </div>
                    <div className="p-5 space-y-4">
                      <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-sm text-amber-800">
                        <p><strong>Valor total:</strong> {fmt(quote.total_final)}</p>
                      </div>
                      <div>
                        <label className="block text-sm font-medium text-gray-700 mb-1">
                          Motivo / justificativa *
                        </label>
                        <textarea
                          rows={4}
                          value={discountMotivo}
                          onChange={e => setDiscountMotivo(e.target.value)}
                          placeholder="Descreva o motivo (ex: volume de compra, projeto específico, concorrência)..."
                          className="w-full border border-gray-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400 resize-none"
                        />
                      </div>
                      {discountError && (
                        <div className="bg-red-50 border border-red-300 rounded-xl p-3 text-xs text-red-800 flex items-start gap-2">
                          <AlertTriangle size={14} className="shrink-0 mt-0.5 text-red-500" />
                          <p>{discountError}</p>
                        </div>
                      )}
                      <button
                        onClick={handleRequestDiscount}
                        disabled={!discountMotivo.trim() || discountSending}
                        className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-bold flex items-center justify-center gap-2 transition-colors"
                      >
                        {discountSending
                          ? <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> Enviando…</>
                          : <><BadgePercent size={15} /> Enviar solicitação</>}
                      </button>
                      <button
                        onClick={() => setShowDiscountModal(false)}
                        className="w-full py-1.5 rounded-xl text-sm text-gray-400 hover:text-gray-600 transition-colors"
                      >
                        Cancelar
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Salvar como modelo (item 41) */}
          {showSaveTemplate && (
            <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4 print:hidden">
              <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="font-bold text-gray-900 flex items-center gap-2">
                    <Star size={20} className="text-amber-500" /> Salvar como modelo
                  </h3>
                  <button onClick={() => setShowSaveTemplate(false)} className="p-1.5 rounded-full hover:bg-gray-100">
                    <X size={18} />
                  </button>
                </div>

                {templateSaved ? (
                  <div className="text-center py-6">
                    <CheckCircle2 size={48} className="text-green-500 mx-auto mb-3" />
                    <h4 className="font-bold text-gray-900 mb-2">Modelo salvo!</h4>
                    <p className="text-gray-500 text-sm mb-4">
                      {isAdmin
                        ? 'Já aparece em "Modelos prontos" pra todos os usuários.'
                        : 'Já aparece em "Modelos prontos", só pra você.'}
                    </p>
                    <button onClick={() => setShowSaveTemplate(false)} className="btn-primary px-6 py-2.5">Fechar</button>
                  </div>
                ) : (
                  <>
                    <p className="text-xs text-gray-500 mb-4">
                      Cria um atalho reutilizável com o módulo, inversor e acessórios deste kit (sem o nome/UF do cliente, número de orçamento ou revisões) — aparece em "Modelos prontos" no Monte seu Kit.
                    </p>
                    <div className="mb-4">
                      <label className="block text-sm font-medium text-gray-700 mb-1">Nome do modelo *</label>
                      <input
                        value={templateNome}
                        onChange={e => setTemplateNome(e.target.value)}
                        placeholder={`Ex: Kit ${kitData.panel ? `${((kitData.panelQty || 1) * (kitData.panel.potencia || 0) / 1000).toFixed(2)} kWp` : 'padrão'}`}
                        className="w-full border border-gray-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400"
                      />
                    </div>
                    {templateError && (
                      <div className="bg-red-50 border border-red-300 rounded-xl p-3 text-xs text-red-800 flex items-start gap-2 mb-4">
                        <AlertTriangle size={14} className="shrink-0 mt-0.5 text-red-500" />
                        <p>{templateError}</p>
                      </div>
                    )}
                    <div className="flex gap-3">
                      <button
                        onClick={async () => {
                          if (!templateNome.trim()) { setTemplateError('Dê um nome pro modelo.'); return }
                          setSavingTemplate(true)
                          setTemplateError('')
                          const { error } = await createTemplateFromQuote(templateNome.trim(), kitData, { userId: session?.user?.id, isAdmin })
                          setSavingTemplate(false)
                          if (error) { setTemplateError('Erro ao salvar: ' + (error.message || 'erro desconhecido')); return }
                          setTemplateSaved(true)
                        }}
                        disabled={savingTemplate}
                        className="flex-1 bg-amber-500 hover:bg-amber-600 text-white font-semibold py-2.5 rounded-xl flex items-center justify-center gap-2 disabled:opacity-50"
                      >
                        {savingTemplate
                          ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                          : <Star size={16} />}
                        Salvar modelo
                      </button>
                      <button onClick={() => setShowSaveTemplate(false)} className="btn-outline px-5 py-2.5">Cancelar</button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
          </>)}
        </div>
      </div>
    </div>
    </>
  )
}

// ─── Revision Detail Modal ─────────────────────────────────────────────────────
function RevisionDetailModal({ quote, revision, onClose }) {
  const { profile, isAdmin } = useAuth()
  const { tableInfo, condicoes } = useProducts()
  const kitData = quote.data || {}
  const ownerProfile = quote.profiles || profile
  const [isPrinting, setIsPrinting] = useState(false)

  const handlePrint = () => setIsPrinting(true)

  return (
    <>
      {isPrinting && (
        <ProposalOutput
          proposal={proposalFromQuote(quote, { ownerProfile, tableInfo, condicoes, revision })}
          mode="print"
          onClose={() => setIsPrinting(false)}
        />
      )}

      <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[92vh] overflow-y-auto">

          {/* Header */}
          <div className="sticky top-0 bg-weg-blue text-white px-6 py-4 flex items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 flex-wrap mb-1">
                {kitData.numero_orcamento && (
                  <span className="font-mono font-bold text-lg">{kitData.numero_orcamento}</span>
                )}
                <span className="bg-white/20 text-xs font-semibold px-2 py-0.5 rounded-full">
                  Rev. {revision.revisao}
                </span>
              </div>
              <p className="text-white/80 text-sm">{quote.nome_projeto}</p>
              {kitData.clienteNome && (
                <p className="text-white/60 text-xs">{kitData.clienteNome}</p>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <StatusBadge status="revisada" />
              <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-white/20">
                <X size={20} />
              </button>
            </div>
          </div>

          <div className="p-6 space-y-6">

            {/* Kit items table */}
            <div>
              <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2 flex items-center gap-2">
                <Package size={13} /> Composição do kit
              </h4>
              <div className="rounded-xl border border-gray-200 overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50 border-b border-gray-200">
                      <th className="text-left px-4 py-2.5 font-semibold text-gray-500 text-xs">Item</th>
                      <th className="text-left px-4 py-2.5 font-semibold text-gray-500 text-xs hidden sm:table-cell">Produto / SAP</th>
                      <th className="text-center px-3 py-2.5 font-semibold text-gray-500 text-xs">Qtd</th>
                      <th className="text-right px-3 py-2.5 font-semibold text-gray-500 text-xs">Unitário</th>
                      <th className="text-right px-4 py-2.5 font-semibold text-gray-500 text-xs">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(revision.items || []).length === 0 ? (
                      <tr><td colSpan={5} className="text-center py-6 text-gray-400 text-xs italic">Itens não disponíveis para esta revisão.</td></tr>
                    ) : revision.items.map((item, i) => (
                      <tr key={i} className="border-b border-gray-50 last:border-0 hover:bg-gray-50/50">
                        <td className="px-4 py-2.5 font-medium text-gray-800 text-xs">{item.label}</td>
                        <td className="px-4 py-2.5 text-gray-500 text-xs hidden sm:table-cell">
                          <div className="truncate max-w-[200px]">{item.produto}</div>
                          <div className="font-mono text-gray-400">{item.codigo_sap}</div>
                        </td>
                        <td className="px-3 py-2.5 text-center font-bold text-gray-700 text-xs">{item.qty} {item.unit}</td>
                        <td className="px-3 py-2.5 text-right text-gray-500 text-xs">{fmt(item.preco_unit)}</td>
                        <td className="px-4 py-2.5 text-right font-bold text-gray-800 text-xs">{fmt(item.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Financial summary */}
            <div className="bg-gray-50 rounded-xl p-4 space-y-2">
              {isAdmin && revision.frete && (
                <div className="flex justify-between text-sm text-gray-400">
                  <span>Frete — {revision.frete}</span>
                  <span className="text-green-600 font-medium">Incluso</span>
                </div>
              )}
              <div className={`${isAdmin && revision.frete ? 'border-t border-gray-200 pt-2' : ''} flex justify-between font-extrabold text-gray-900`}>
                <span>Total Final</span>
                <span className="text-weg-blue text-lg">{fmt(revision.total_final)}</span>
              </div>
            </div>

            {/* Actions */}
            <div className="border-t border-gray-100 pt-4 flex flex-wrap gap-2 justify-end">
              <button
                onClick={handlePrint}
                className="flex items-center gap-1.5 text-sm text-gray-600 border border-gray-200 hover:border-gray-300 bg-white px-4 py-2 rounded-xl font-semibold"
              >
                <Printer size={15} /> Imprimir / PDF
              </button>
              <button
                onClick={onClose}
                className="flex items-center gap-1.5 text-sm text-white bg-weg-blue hover:bg-weg-blue/90 px-4 py-2 rounded-xl font-semibold"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}

// ─── Proposta unificada (item 35) ──────────────────────────────────────────────
// Consolida várias cotações do mesmo cliente numa única proposta: total geral
// (com desconto opcional de pacote), kWp somado, lista de materiais por SAP
// (quantidades somadas entre os kits) e validade = a da cotação que vence
// primeiro (nunca estende o prazo além do que já foi prometido em alguma delas).
// Exportado: o Admin usa o mesmo modal (item: unificar/comparar no Admin).
// Desconto do pacote só aparece pro admin — cliente não se dá desconto.
export function UnifiedProposalModal({ quotes, condicoes, tableInfo, onClose, onSaved }) {
  const { isAdmin, profile } = useAuth()
  const [desconto, setDesconto] = useState(0)
  const [output, setOutput] = useState(null) // null | 'print' | 'share'
  const unified = useMemo(() => buildUnifiedProposal(quotes, isAdmin ? desconto : 0), [quotes, desconto, isAdmin])
  // Salvar como proposta unificada (cotação própria, número EFF novo)
  const [confirmSalvar, setConfirmSalvar] = useState(false)
  const [salvando, setSalvando] = useState(false)
  const [salvoErro, setSalvoErro] = useState('')
  const [salvoNumero, setSalvoNumero] = useState('')

  const salvarUnificada = async () => {
    setSalvando(true); setSalvoErro('')
    const dono = quotes[0]?.profiles || (isAdmin ? {} : profile) || {}
    const p = proposalFromUnified(quotes, unified, { ownerProfile: dono, tableInfo, condicoes })
    const apresentacao = {
      titulo: p.titulo, kitsUnificados: p.kitsUnificados, estrutura: p.estrutura,
      equipamentos: p.equipamentos, stats: p.stats, referenciaCliente: p.referenciaCliente,
    }
    const { data, error } = await supabase.rpc('save_unified_quote', {
      p_quote_ids: quotes.map(q => q.id),
      p_desconto_pacote: isAdmin ? Number(desconto) || 0 : 0,
      p_apresentacao: apresentacao,
    })
    setSalvando(false)
    if (error) { setSalvoErro(error.message || 'Não foi possível salvar.'); return }
    const row = Array.isArray(data) ? data[0] : data
    setSalvoNumero(row?.numero || '')
    setConfirmSalvar(false)
  }
  // Atualiza a lista só ao fechar (se atualizar antes, a seleção some e o
  // modal ficaria vazio na frente do usuário)
  const fechar = () => { if (salvoNumero) onSaved?.(); onClose() }

  let outputEl = null
  if (output) {
    // Cotações do próprio cliente vêm sem `profiles` (a lista dele não faz o
    // join) — aí o dono é quem está logado. Admin vê sempre o dono da cotação.
    const dono = quotes[0]?.profiles || (isAdmin ? {} : profile) || {}
    const proposal = proposalFromUnified(quotes, unified, { ownerProfile: dono, tableInfo, condicoes })
    outputEl = (
      <ProposalOutput
        proposal={proposal}
        mode={output}
        phone={dono.telefone || ''}
        nome={dono.nome || ''}
        onClose={() => setOutput(null)}
      />
    )
  }

  return (
    <>
    {outputEl}
    <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
        <div className="bg-weg-blue text-white px-6 py-4 rounded-t-2xl flex items-center justify-between sticky top-0">
          <h3 className="font-bold flex items-center gap-2"><Layers size={18} /> Unificar {quotes.length} cotações</h3>
          <button onClick={fechar} className="p-1.5 rounded-full hover:bg-white/20"><X size={18} /></button>
        </div>
        <div className="p-6 space-y-5">
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-gray-50 rounded-xl border border-gray-100 p-4">
              <p className="text-xs text-gray-500 uppercase font-semibold mb-1">Total geral (kWp)</p>
              <p className="text-2xl font-extrabold text-weg-blue">{unified.totalKwp} kWp</p>
            </div>
            <div className="bg-gray-50 rounded-xl border border-gray-100 p-4">
              <p className="text-xs text-gray-500 uppercase font-semibold mb-1">Validade</p>
              <p className="text-base font-bold text-gray-800">
                {unified.validadeMinima ? fmtLocalDate(unified.validadeMinima) : 'Sem validade definida'}
              </p>
              <p className="text-[11px] text-gray-400 mt-0.5">Vale a data da cotação que vence primeiro</p>
            </div>
          </div>

          {isAdmin && (
            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase mb-1.5">Desconto do pacote (%)</label>
              <input
                type="number" min="0" max="100" step="0.5"
                value={desconto}
                onChange={e => setDesconto(e.target.value === '' ? 0 : Number(e.target.value))}
                className="w-32 border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-weg-blue"
              />
            </div>
          )}

          <div className="border border-gray-100 rounded-xl overflow-hidden">
            <div className="bg-gray-50 px-4 py-2 text-xs font-semibold text-gray-500 uppercase">
              Materiais consolidados por SAP ({unified.materiais.length} itens)
            </div>
            <div className="max-h-56 overflow-y-auto divide-y divide-gray-50">
              {unified.materiais.map((item, i) => (
                <div key={i} className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
                  <ItemThumb label={item.label} produto={item.produto} />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-gray-800 truncate">{item.produto || item.label}</p>
                    <p className="text-xs text-gray-400 font-mono">SAP: {item.codigo_sap || '—'}</p>
                  </div>
                  <div className="text-right shrink-0 pl-3">
                    <p className="font-semibold text-gray-700">{item.qty} {item.unit}</p>
                    <p className="text-xs text-gray-400">{fmt(item.total)}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="bg-weg-blue/5 border border-weg-blue/20 rounded-xl p-4 flex items-center justify-between">
            <div>
              {unified.descontoPct > 0 && (
                <p className="text-xs text-gray-400 line-through">{fmt(unified.totalBruto)}</p>
              )}
              <p className="text-xs text-gray-500 uppercase font-semibold">Total geral</p>
            </div>
            <p className="text-2xl font-extrabold text-weg-blue">{fmt(unified.totalComDesconto)}</p>
          </div>

          <div className="flex flex-wrap gap-3">
            <button
              onClick={() => setOutput('print')}
              className="flex-1 min-w-[160px] flex items-center justify-center gap-2 bg-weg-blue hover:bg-weg-blue/90 text-white font-semibold py-3 rounded-xl"
            >
              <Printer size={16} /> Gerar PDF único
            </button>
            <button
              onClick={() => setOutput('share')}
              className="flex-1 min-w-[160px] flex items-center justify-center gap-2 bg-green-600 hover:bg-green-700 text-white font-semibold py-3 rounded-xl"
            >
              <MessageCircle size={16} /> Enviar por WhatsApp
            </button>
            <button onClick={fechar} className="btn-outline px-5 py-3">Fechar</button>
          </div>

          {/* Salvar como proposta unificada */}
          {salvoNumero ? (
            <div className="rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
              <strong>Proposta unificada {salvoNumero} salva.</strong> Ela aparece na lista com o selo "Unificada", e as cotações
              selecionadas ficam marcadas como parte dela. Ao fechar a {salvoNumero}, todas fecham juntas.
            </div>
          ) : confirmSalvar ? (
            <div className="rounded-xl border border-violet-200 bg-violet-50 px-4 py-3 text-sm space-y-2">
              <p className="font-semibold text-violet-900">Deseja salvar esta proposta unificada?</p>
              <p className="text-violet-800 text-xs">
                Ela vira uma cotação própria, com número novo, reunindo {quotes.map(q => q.data?.numero_orcamento || q.id.slice(0, 8).toUpperCase()).join(' + ')}.
                As cotações continuam na lista, marcadas como parte dela. Fechar a unificada fecha todas; fechar uma sozinha cancela a unificada.
              </p>
              {salvoErro && <p className="text-xs text-red-600 font-semibold">{salvoErro}</p>}
              <div className="flex gap-2">
                <button onClick={salvarUnificada} disabled={salvando} className="text-xs font-semibold text-white bg-violet-700 hover:bg-violet-800 px-4 py-2 rounded-lg disabled:opacity-50">
                  {salvando ? 'Salvando…' : 'Sim, salvar proposta unificada'}
                </button>
                <button onClick={() => { setConfirmSalvar(false); setSalvoErro('') }} disabled={salvando} className="text-xs font-semibold text-gray-500 px-3 py-2 rounded-lg hover:bg-white">Agora não</button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setConfirmSalvar(true)}
              className="w-full flex items-center justify-center gap-2 border-2 border-violet-300 text-violet-700 hover:bg-violet-50 font-semibold py-2.5 rounded-xl text-sm"
            >
              <Layers size={15} /> Salvar como proposta unificada
            </button>
          )}
        </div>
      </div>
    </div>
    </>
  )
}

// ─── Main page ─────────────────────────────────────────────────────────────────
const CLOSED_STATUSES = ['fechado', 'faturado', 'em_transporte', 'implantado', 'perdida']

export default function MinhasCotacoesPage({ onLoadQuote, initialQuoteId, onQuoteUrlChange }) {
  const { session, profile, isAdmin } = useAuth()
  const { catalogProducts, condicoes, tableInfo: rootTableInfo } = useProducts()
  const [quotes, setQuotes]           = useState([])
  const [loading, setLoading]         = useState(true)
  const [selectedQuote, setSelectedQuote] = useState(null)
  // Item 44: sincroniza o detalhe aberto com a URL nos dois sentidos.
  // "De fora pra dentro": um link direto, ou Voltar/Avançar do navegador,
  // muda `initialQuoteId` (reflete a URL atual, controlado pelo App.jsx) —
  // esse efeito abre ou fecha o detalhe certo aqui. Se a cotação do link não
  // existir nesta lista (não é dona/admin, ou foi apagada), só não abre nada
  // — RLS já garante que `quotes` só traz o que esse usuário pode ver mesmo.
  useEffect(() => {
    if (loading) return
    if ((selectedQuote?.id || null) === (initialQuoteId || null)) return
    if (initialQuoteId) {
      const match = quotes.find(q => q.id === initialQuoteId)
      if (match) setSelectedQuote(match)
    } else {
      setSelectedQuote(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuoteId, loading])

  // "De dentro pra fora": abrir/fechar uma cotação aqui (clique numa linha,
  // botão Fechar do modal etc.) avisa o App.jsx pra atualizar a URL — vira
  // um link compartilhável (item 44) e mantém Voltar/Avançar funcionando.
  useEffect(() => {
    onQuoteUrlChange?.(selectedQuote?.id || null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedQuote?.id])
  const [expandedId, setExpandedId]   = useState(null)
  const [confirmDelete, setConfirmDelete] = useState(null)
  const [deletingId, setDeletingId]   = useState(null)
  const [actionError, setActionError] = useState('')
  const flashActionError = (msg) => {
    setActionError(msg)
    setTimeout(() => setActionError(prev => prev === msg ? '' : prev), 6000)
  }
  const [activeTab, setActiveTab]     = useState('ativas') // 'ativas' | 'fechados' | 'equipe'
  const [printRevisionData, setPrintRevisionData] = useState(null) // { quote, r }
  const [selectedRevision, setSelectedRevision] = useState(null) // { quote, revision }
  const [teamMembers, setTeamMembers] = useState([])
  const [teamLoading, setTeamLoading] = useState(false)
  // Admin: all quotes
  const [allQuotes, setAllQuotes]               = useState([])
  const [allQuotesLoading, setAllQuotesLoading] = useState(false)
  const [allQuotesLoaded, setAllQuotesLoaded]   = useState(false)
  const [adminSearch, setAdminSearch]           = useState('')
  const [adminStatusFilter, setAdminStatusFilter] = useState('todas')
  const [adminViewMode, setAdminViewMode]       = useState('cards') // 'cards' | 'table'
  const [adminExpandedId, setAdminExpandedId]   = useState(null)
  const [compareRevs, setCompareRevs]           = useState(null) // { a, b } — item 34
  // Unificar cotações por cliente (item 35)
  // Selo "Lista nova": cotação feita numa lista de preços anterior à atual
  const [listaInfo, setListaInfo] = useState(null)
  const [listaModalQuote, setListaModalQuote] = useState(null)
  const listaKey = quotes.map(q => `${q.id}:${q.current_version_id}:${q.status}`).join(',')
  useEffect(() => {
    if (!quotes.length) return
    loadListaInfo(quotes).then(setListaInfo).catch(e => console.warn('[listaInfo]', e?.message))
  }, [listaKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const [unifyMode, setUnifyMode]         = useState(false)
  const [unifySelected, setUnifySelected] = useState(() => new Set())
  const [showUnifyModal, setShowUnifyModal] = useState(false)
  const [showCompareModal, setShowCompareModal] = useState(false) // item 37
  const toggleUnifySelected = (id) => {
    setUnifySelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }
  const exitUnifyMode = () => { setUnifyMode(false); setUnifySelected(new Set()) }

  const handlePrintRevision = (quote, r) => setPrintRevisionData({ quote, r })

  const activeQuotes = quotes.filter(q => !CLOSED_STATUSES.includes(q.status))
  const closedQuotes = quotes.filter(q => CLOSED_STATUSES.includes(q.status))

  const adminFilteredQuotes = useMemo(() => {
    return allQuotes.filter(q => {
      const qp  = q.profiles || {}
      const kd  = q.data || {}
      const hay = `${qp.nome || ''} ${qp.empresa || ''} ${kd.clienteNome || ''} ${kd.numero_orcamento || ''} ${q.nome_projeto || ''}`.toLowerCase()
      const matchSearch = !adminSearch || hay.includes(adminSearch.toLowerCase())
      const matchStatus = adminStatusFilter === 'todas' || q.status === adminStatusFilter
      return matchSearch && matchStatus
    })
  }, [allQuotes, adminSearch, adminStatusFilter])

  const fetchQuotes = async (silent = false) => {
    if (!session?.user?.id) return
    if (!silent) setLoading(true)
    const { data, error } = await supabase
      .from('quotes')
      .select('*, quote_items(*)')
      .eq('user_id', session.user.id)
      .order('created_at', { ascending: false })
      .order('ordem', { foreignTable: 'quote_items' })
    if (error) {
      console.error('[fetchQuotes]', error)
      if (!silent) flashActionError('Erro ao carregar suas cotações. Tente recarregar a página.')
      if (!silent) setLoading(false)
      return
    }
    setQuotes(data || [])
    if (!silent) setLoading(false)
  }

  const fetchAllQuotes = async (silent = false) => {
    if (!isAdmin) return
    if (!silent) setAllQuotesLoading(true)
    const { data, error } = await supabase
      .from('quotes')
      .select('*, quote_items(*), profiles(nome, empresa, cnpj, telefone, numero_usuario, role)')
      .order('created_at', { ascending: false })
      .order('ordem', { foreignTable: 'quote_items' })
    if (error) {
      console.error('[fetchAllQuotes]', error)
      if (!silent) flashActionError('Erro ao carregar todas as cotações. Tente recarregar a página.')
      if (!silent) setAllQuotesLoading(false)
      return
    }
    setAllQuotes(data || [])
    if (!silent) setAllQuotesLoading(false)
    setAllQuotesLoaded(true)
  }

  useEffect(() => { fetchQuotes() }, [session?.user?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (activeTab === 'todos' && isAdmin && !allQuotesLoaded) fetchAllQuotes()
  }, [activeTab, isAdmin]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const cnpj = profile?.cnpj
    if (!cnpj || !session?.user?.id) { setTeamMembers([]); return }
    setTeamLoading(true)
    supabase
      .rpc('list_team_members')
      .order('created_at', { ascending: true })
      .then(({ data }) => { setTeamLoading(false); setTeamMembers(data || []) })
      .catch(() => { setTeamLoading(false); setTeamMembers([]) })
  }, [profile?.cnpj, session?.user?.id])

  const handleStatusChange = (id, newStatus) => {
    setQuotes(qs => qs.map(q => q.id === id ? { ...q, status: newStatus } : q))
    // Update the selected quote too if it's open
    setSelectedQuote(prev => prev?.id === id ? { ...prev, status: newStatus } : prev)
  }

  // Admin: trava/destrava o preço de uma cotação vencida (honra o preço antigo
  // em vez de reprecificar automaticamente pela lista atual no próximo save).
  const handleTogglePriceLock = async (id, locked) => {
    const { error } = await supabase.rpc('override_price_lock', { p_quote_id: id, p_locked: locked })
    if (error) {
      console.error('[handleTogglePriceLock]', error)
      flashActionError('Erro ao travar/destravar o preço. Tente novamente.')
      return
    }
    setQuotes(qs => qs.map(q => q.id === id ? { ...q, price_locked: locked } : q))
    setAllQuotes(qs => qs.map(q => q.id === id ? { ...q, price_locked: locked } : q))
    if (locked) { try { notifyPrecoTravado({ quoteId: id }) } catch (_) {} }
  }

  // Atalho rápido para cotação vencida: reprecifica pela lista vigente (e
  // renova a validade) ou só renova a validade mantendo o preço atual.
  const [requotingId, setRequotingId] = useState(null)
  const handleRequote = async (id, reprice) => {
    setRequotingId(id)
    const { data, error } = await supabase.rpc('requote_quote', { p_quote_id: id, p_reprice: reprice })
    setRequotingId(null)
    if (error) {
      console.error('[handleRequote]', error)
      flashActionError('Erro ao revalidar a cotação. Tente novamente.')
      return
    }
    const row = Array.isArray(data) ? data[0] : data
    if (!row) return
    const patch = q => q.id === id ? {
      ...q,
      subtotal: row.subtotal,
      total_final: row.total_final,
      valid_until: row.valid_until,
      price_locked: reprice ? false : q.price_locked,
    } : q
    setQuotes(qs => qs.map(patch))
    setAllQuotes(qs => qs.map(patch))
  }

  const handleDelete = async (id) => {
    setDeletingId(id)
    const { error: itemsErr } = await supabase.from('quote_items').delete().eq('quote_id', id)
    const { error: quoteErr } = await supabase.from('quotes').delete().eq('id', id)
    setDeletingId(null)
    const error = itemsErr || quoteErr
    if (error) {
      console.error('[handleDelete]', error)
      // Não remove da lista local — senão a cotação "some" e volta no
      // próximo refresh, parecendo um bug ainda mais confuso que um erro.
      flashActionError(error.message || 'Erro ao excluir a cotação. Tente novamente.')
      return
    }
    setQuotes(qs => qs.filter(q => q.id !== id))
    setConfirmDelete(null)
  }

  if (loading) return (
    <div className="flex items-center justify-center py-24">
      <div className="w-8 h-8 border-4 border-weg-blue border-t-transparent rounded-full animate-spin" />
    </div>
  )

  return (
    <>
    {/* Comparar revisões (item 34) */}
    {compareRevs && (
      <RevisionCompareModal revA={compareRevs.a} revB={compareRevs.b} onClose={() => setCompareRevs(null)} />
    )}

    {/* Unificar cotações por cliente (item 35) */}
    {showUnifyModal && (
      <UnifiedProposalModal
        quotes={activeQuotes.filter(q => unifySelected.has(q.id))}
        condicoes={condicoes}
        tableInfo={rootTableInfo}
        onClose={() => setShowUnifyModal(false)}
        onSaved={() => { fetchQuotes(true); exitUnifyMode() }}
      />
    )}

    {/* Comparar 2 ou 3 cotações lado a lado (item 37) */}
    {listaModalQuote && listaInfo && (
      <ListaNovaModal
        quote={listaModalQuote}
        info={listaInfo}
        isAdmin={false}
        onClose={() => setListaModalQuote(null)}
      />
    )}
    {showCompareModal && (
      <QuotesCompareModal
        quotes={activeQuotes.filter(q => unifySelected.has(q.id))}
        onClose={() => setShowCompareModal(false)}
      />
    )}

    {/* Impressão de revisão direto da lista — mesma proposta (layout de design/) */}
    {printRevisionData && (
      <ProposalOutput
        proposal={proposalFromQuote(printRevisionData.quote, {
          ownerProfile: printRevisionData.quote.profiles || profile,
          tableInfo: rootTableInfo, condicoes, revision: printRevisionData.r,
        })}
        mode="print"
        onClose={() => setPrintRevisionData(null)}
      />
    )}

    <div className="max-w-6xl mx-auto px-4 py-8">
      {actionError && (
        <div className="mb-4 bg-red-50 border border-red-200 text-red-700 text-sm rounded-lg px-4 py-2.5">
          {actionError}
        </div>
      )}
      {/* Header */}
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <div>
          <h1 className="text-xl sm:text-2xl font-extrabold text-gray-900 flex items-center gap-2">
            <FileText size={22} className="text-weg-blue" /> Minhas Cotações
          </h1>
          <p className="text-gray-400 text-sm mt-0.5">{quotes.length} cotaç{quotes.length === 1 ? 'ão' : 'ões'} salvas</p>
        </div>
        <button
          onClick={fetchQuotes}
          className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-weg-blue px-3 py-2 rounded-lg hover:bg-gray-100"
        >
          <RefreshCw size={14} /> Atualizar
        </button>
      </div>

      {/* Tab switcher */}
      <div className="flex gap-2 mb-6 overflow-x-auto scrollbar-none pb-1">
        <button
          onClick={() => setActiveTab('ativas')}
          className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl font-semibold text-sm border-2 transition-colors shrink-0 ${
            activeTab === 'ativas'
              ? 'bg-weg-blue text-white border-weg-blue'
              : 'bg-white text-gray-500 border-gray-200 hover:border-weg-blue/50'
          }`}
        >
          <FileText size={15} /> Cotações Ativas
          {activeQuotes.length > 0 && (
            <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${activeTab === 'ativas' ? 'bg-white/20' : 'bg-weg-blue/10 text-weg-blue'}`}>
              {activeQuotes.length}
            </span>
          )}
        </button>
        {!isAdmin && (
          <button
            onClick={() => setActiveTab('painel')}
            className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl font-semibold text-sm border-2 transition-colors shrink-0 ${
              activeTab === 'painel'
                ? 'bg-green-600 text-white border-green-600'
                : 'bg-white text-gray-500 border-gray-200 hover:border-green-400'
            }`}
          >
            <TrendingUp size={15} /> Meu Painel
          </button>
        )}
        <button
          onClick={() => setActiveTab('fechados')}
          className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl font-semibold text-sm border-2 transition-colors shrink-0 ${
            activeTab === 'fechados'
              ? 'bg-orange-500 text-white border-orange-500'
              : 'bg-white text-gray-500 border-gray-200 hover:border-orange-400'
          }`}
        >
          <Package size={15} /> Kits Fechados
          {closedQuotes.length > 0 && (
            <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${activeTab === 'fechados' ? 'bg-white/20' : 'bg-orange-100 text-orange-600'}`}>
              {closedQuotes.length}
            </span>
          )}
        </button>
        {profile?.cnpj && (
          <button
            onClick={() => setActiveTab('equipe')}
            className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl font-semibold text-sm border-2 transition-colors shrink-0 ${
              activeTab === 'equipe'
                ? 'bg-indigo-600 text-white border-indigo-600'
                : 'bg-white text-gray-500 border-gray-200 hover:border-indigo-400'
            }`}
          >
            <Users size={15} /> Minha Equipe
            {teamMembers.length > 0 && (
              <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${activeTab === 'equipe' ? 'bg-white/20' : 'bg-indigo-100 text-indigo-600'}`}>
                {teamMembers.length}
              </span>
            )}
          </button>
        )}
        {isAdmin && (
          <button
            onClick={() => setActiveTab('todos')}
            className={`flex items-center gap-2 px-4 sm:px-5 py-2.5 rounded-xl font-semibold text-sm border-2 transition-colors shrink-0 ${
              activeTab === 'todos'
                ? 'bg-violet-600 text-white border-violet-600'
                : 'bg-white text-gray-500 border-gray-200 hover:border-violet-400'
            }`}
          >
            <Shield size={15} /> Todas as Cotações
            {allQuotes.length > 0 && (
              <span className={`text-xs px-2 py-0.5 rounded-full font-bold ${activeTab === 'todos' ? 'bg-white/20' : 'bg-violet-100 text-violet-600'}`}>
                {allQuotes.length}
              </span>
            )}
          </button>
        )}
      </div>

      {/* ── KITS FECHADOS TAB ── */}
      {/* ── MEU PAINEL (item 42) ── */}
      {activeTab === 'painel' && (() => {
        const painel = calcPainelIntegrador(quotes)
        const mesLabel = new Date().toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })
        return (
          <div className="space-y-4">
            <p className="text-sm text-gray-500 -mt-2 capitalize">Resumo de {mesLabel}</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-white rounded-2xl border border-blue-100 shadow-sm p-5">
                <div className="flex items-center gap-2 mb-2 text-weg-blue">
                  <Zap size={18} /> <span className="text-xs font-semibold uppercase tracking-wide">kWp cotado</span>
                </div>
                <p className="text-3xl font-extrabold text-gray-900">{painel.kwpCotado.toLocaleString('pt-BR')} <span className="text-base font-semibold text-gray-400">kWp</span></p>
                <p className="text-xs text-gray-400 mt-1">{painel.qtdCotadas} cotaç{painel.qtdCotadas === 1 ? 'ão' : 'ões'} · {fmt(painel.totalCotado)}</p>
              </div>
              <div className="bg-white rounded-2xl border border-orange-100 shadow-sm p-5">
                <div className="flex items-center gap-2 mb-2 text-orange-600">
                  <Package size={18} /> <span className="text-xs font-semibold uppercase tracking-wide">kWp fechado</span>
                </div>
                <p className="text-3xl font-extrabold text-gray-900">{painel.kwpFechado.toLocaleString('pt-BR')} <span className="text-base font-semibold text-gray-400">kWp</span></p>
                <p className="text-xs text-gray-400 mt-1">{painel.qtdFechadas} kit{painel.qtdFechadas === 1 ? '' : 's'} · {fmt(painel.totalFechado)}</p>
              </div>
              <div className="bg-white rounded-2xl border border-green-100 shadow-sm p-5">
                <div className="flex items-center gap-2 mb-2 text-green-700">
                  <Sun size={18} /> <span className="text-xs font-semibold uppercase tracking-wide">Economia gerada</span>
                </div>
                <p className="text-3xl font-extrabold text-gray-900">{fmt(painel.economiaGerada)}</p>
                <p className="text-xs text-gray-400 mt-1">por mês, pros clientes dos kits fechados</p>
              </div>
            </div>
            {painel.qtdCotadas === 0 && (
              <p className="text-center text-gray-400 text-sm py-6">Nenhuma cotação criada este mês ainda.</p>
            )}
          </div>
        )
      })()}

      {activeTab === 'fechados' && (
        closedQuotes.length === 0 ? (
          <div className="bg-white rounded-2xl border border-gray-100 shadow-sm py-20 text-center">
            <Package size={48} className="text-gray-200 mx-auto mb-4" />
            <h3 className="text-lg font-semibold text-gray-500 mb-2">Nenhum kit fechado</h3>
            <p className="text-sm text-gray-400">Kits fechados para implantação aparecerão aqui.</p>
          </div>
        ) : (
          <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-gray-100 bg-orange-50">
                    <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Data</th>
                    <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Cotação / Referência</th>
                    <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide hidden md:table-cell">Potência</th>
                    <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide hidden md:table-cell">Frete</th>
                    <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Status</th>
                    <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide hidden md:table-cell">OV</th>
                    <th className="text-right px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {closedQuotes.map(q => {
                    const kd = q.data || {}
                    const st = STATUS_STYLE[q.status] || STATUS_STYLE.fechado
                    const Icon = st.icon
                    return (
                      <tr key={q.id} className="border-b border-gray-50 hover:bg-orange-50/30 transition-colors">
                        <td className="px-4 py-3.5 whitespace-nowrap">
                          <span className="text-sm text-gray-600">{fmtDate(q.created_at)}</span>
                          <span className="block text-xs text-gray-400">{fmtTime(q.created_at)}</span>
                        </td>
                        <td className="px-4 py-3.5">
                          <button onClick={() => setSelectedQuote(q)} className="font-mono font-bold text-sm text-weg-blue hover:underline">
                            {kd.numero_orcamento || q.id.slice(0, 8).toUpperCase()}
                          </button>
                          {kd.referencia_cliente && (
                            <p className="text-xs text-gray-400 mt-0.5 truncate max-w-[160px]">{kd.referencia_cliente}</p>
                          )}
                        </td>
                        <td className="px-4 py-3.5 hidden md:table-cell">
                          <span className="text-sm font-semibold text-gray-700">{q.kwp} kWp</span>
                          <p className="text-xs text-gray-400">{(q.kit_type || '').replace(/_/g, ' ')}</p>
                        </td>
                        <td className="px-4 py-3.5 text-xs text-gray-400 hidden md:table-cell truncate max-w-[140px]">
                          {q.frete_nome || '—'}
                        </td>
                        <td className="px-4 py-3.5">
                          <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${st.cls}`}>
                            <Icon size={11} /> {st.label}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 hidden md:table-cell">
                          {kd.ov_numero
                            ? <span className="font-mono text-xs font-bold text-gray-700 bg-gray-100 px-2 py-0.5 rounded">{kd.ov_numero}</span>
                            : <span className="text-xs text-gray-300">—</span>}
                        </td>
                        <td className="px-4 py-3.5 text-right font-bold text-gray-800 text-sm whitespace-nowrap">
                          {fmt(q.total_final)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )
      )}

      {/* ── MINHA EQUIPE TAB ── */}
      {activeTab === 'equipe' && (
        <div className="space-y-4">
          {/* Current user card */}
          <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-4">
            <p className="text-xs font-semibold text-indigo-500 uppercase tracking-wide mb-1">Você</p>
            <p className="font-bold text-gray-900">{profile?.nome || '—'}</p>
            {profile?.empresa && (
              <p className="text-sm text-gray-500 flex items-center gap-1 mt-0.5">
                <Building2 size={12} className="text-gray-400" /> {profile.empresa}
              </p>
            )}
            <p className="font-mono text-xs text-gray-400 mt-1">{profile?.cnpj}</p>
          </div>

          {teamLoading && (
            <div className="flex items-center justify-center py-12">
              <div className="w-7 h-7 border-4 border-indigo-400 border-t-transparent rounded-full animate-spin" />
            </div>
          )}

          {!teamLoading && teamMembers.length === 0 && (
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm py-16 text-center">
              <Users size={44} className="text-gray-200 mx-auto mb-3" />
              <h3 className="text-base font-semibold text-gray-500 mb-1">Equipe com apenas você</h3>
              <p className="text-sm text-gray-400">Outros usuários que cadastrarem o CNPJ <span className="font-mono">{profile?.cnpj}</span> aparecerão aqui.</p>
            </div>
          )}

          {!teamLoading && teamMembers.length > 0 && (
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
              <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-2">
                <Users size={15} className="text-indigo-500" />
                <span className="font-semibold text-gray-800 text-sm">
                  {teamMembers.length} outro{teamMembers.length !== 1 ? 's' : ''} membro{teamMembers.length !== 1 ? 's' : ''} na equipe
                </span>
              </div>
              <ul className="divide-y divide-gray-50">
                {teamMembers.map(m => {
                  const statusStyle =
                    m.status === 'ativo'    ? 'bg-green-100 text-green-700'  :
                    m.status === 'recusado' ? 'bg-red-100 text-red-600'      :
                                              'bg-yellow-100 text-yellow-700'
                  const statusLabel =
                    m.status === 'ativo'    ? 'Ativo'    :
                    m.status === 'recusado' ? 'Recusado' : 'Pendente'
                  const initials = (name) => (name || '?').split(' ').slice(0, 2).map(n => n[0]).join('').toUpperCase()
                  return (
                    <li key={m.id} className="flex items-center gap-3 px-4 py-3">
                      <div className="w-9 h-9 rounded-full bg-indigo-100 text-indigo-600 flex items-center justify-center font-bold text-sm shrink-0">
                        {initials(m.nome)}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-gray-900 text-sm truncate">{m.nome || '—'}</p>
                        {m.telefone && (
                          <p className="text-xs text-gray-400 flex items-center gap-1 mt-0.5">
                            <PhoneIcon size={11} /> {m.telefone}
                          </p>
                        )}
                      </div>
                      <span className={`text-xs px-2.5 py-1 rounded-full font-semibold shrink-0 ${statusStyle}`}>
                        {statusLabel}
                      </span>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* ── COTAÇÕES ATIVAS TAB ── */}
      {activeTab === 'ativas' && (activeQuotes.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm py-20 text-center">
          <FileText size={48} className="text-gray-200 mx-auto mb-4" />
          <h3 className="text-lg font-semibold text-gray-500 mb-2">Nenhuma cotação ativa</h3>
          <p className="text-sm text-gray-400">Acesse "Monte seu Kit" e imprima uma cotação para ela aparecer aqui.</p>
        </div>
      ) : (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
          {/* Barra de ação — unificar cotações (item 35) */}
          <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-gray-100 bg-gray-50/60 flex-wrap">
            {unifyMode ? (
              <>
                <span className="text-sm text-gray-600">
                  <strong>{unifySelected.size}</strong> selecionada{unifySelected.size !== 1 ? 's' : ''} — 2 ou mais pra unificar, 2 ou 3 pra comparar
                </span>
                <div className="flex gap-2">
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
                    disabled={unifySelected.size < 2}
                    className="flex items-center gap-1.5 text-xs font-semibold text-white bg-weg-blue hover:bg-weg-blue/90 px-3 py-1.5 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Layers size={13} /> Unificar selecionadas
                  </button>
                  <button
                    onClick={exitUnifyMode}
                    className="text-xs font-semibold text-gray-500 hover:bg-gray-100 px-3 py-1.5 rounded-lg"
                  >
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
          {/* Table header */}
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50">
                  {unifyMode && <th className="px-3 py-3 w-10" />}
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Data de Emissão</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Número da Cotação</th>
                  <th className="text-center px-3 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Revisão</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide hidden md:table-cell">Referência do Cliente</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Status</th>
                  <th className="text-right px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide">Valor Total</th>
                  <th className="px-3 py-3 w-16" />
                </tr>
              </thead>
              <tbody>
                {activeQuotes.map(q => {
                  const kitData = q.data || {}
                  const revisoes = kitData.revisoes || []
                  const hasRevisions = revisoes.length > 0
                  const isExpanded = expandedId === q.id
                  const qPanelStock = getPanelStock(kitData.panel, catalogProducts)
                  const qPanelEsgotado = qPanelStock === 'Esgotado' || qPanelStock === 'Sem estoque'
                  // Item 31 — "vence amanhã, quer revalidar?": mesmo cálculo do
                  // cron (valid_until = amanhã), pra mostrar aviso/ação antes de
                  // vencer de verdade, não só depois (como o badge "Vencida" já fazia).
                  const amanha = new Date(); amanha.setHours(0, 0, 0, 0); amanha.setDate(amanha.getDate() + 1)
                  const depoisDeAmanha = new Date(amanha); depoisDeAmanha.setDate(depoisDeAmanha.getDate() + 1)
                  const venceAmanha = !!q.valid_until && new Date(q.valid_until) >= amanha && new Date(q.valid_until) < depoisDeAmanha

                  return (
                    <>
                      {/* Main row — current revision */}
                      <tr
                        key={q.id}
                        className="border-b border-gray-50 hover:bg-gray-50/60 transition-colors"
                      >
                        {unifyMode && (
                          <td className="px-3 py-3.5">
                            <button onClick={() => toggleUnifySelected(q.id)} className="text-weg-blue">
                              {unifySelected.has(q.id) ? <CheckSquare size={18} /> : <Square size={18} className="text-gray-300" />}
                            </button>
                          </td>
                        )}
                        <td className="px-4 py-3.5 whitespace-nowrap">
                          <span className="text-sm text-gray-600">{fmtDate(q.created_at)}</span>
                          <span className="block text-xs text-gray-400">{fmtTime(q.created_at)}</span>
                        </td>
                        <td className="px-4 py-3.5">
                          <button
                            onClick={() => setSelectedQuote(q)}
                            className="font-mono font-bold text-sm text-weg-blue hover:underline"
                          >
                            {kitData.numero_orcamento || q.id.slice(0, 8).toUpperCase()}
                          </button>
                          {isUnificada(q) && (
                            <span className="block mt-0.5 text-[10px] font-bold text-violet-700">Unificada · {numerosOrigem(q).join(' + ')}</span>
                          )}
                          {unificadaAtiva(q, quotes) && (
                            <span className="block mt-0.5 text-[10px] font-semibold text-violet-600">Parte da {unificadaAtiva(q, quotes).numero}</span>
                          )}
                          {listaDesatualizada(q, listaInfo) && (
                            <span className="block mt-0.5">
                              <ListaNovaBadge
                                label={listaInfo.porQuote[q.id].label}
                                labelAtual={listaInfo.currentLabel}
                                onClick={() => setListaModalQuote(q)}
                              />
                            </span>
                          )}
                          {qPanelEsgotado && (
                            <span className="flex items-center gap-1 mt-0.5 text-[10px] font-semibold text-red-600">
                              <AlertTriangle size={10} /> Módulo esgotado
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3.5 text-center">
                          <span className={`text-sm font-bold ${(kitData.revisao || 0) > 0 ? 'text-amber-600' : 'text-gray-500'}`}>
                            {kitData.revisao || 0}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 text-sm text-gray-600 hidden md:table-cell">
                          {kitData.clienteNome || '—'}
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <StatusBadge status={q.status} />
                            {q.valid_until && new Date(q.valid_until) < new Date() && (
                              <span
                                title={`Venceu em ${new Date(q.valid_until).toLocaleDateString('pt-BR')}`}
                                className={`inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap ${
                                  q.price_locked ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-700'
                                }`}
                              >
                                <AlertTriangle size={9} /> {q.price_locked ? 'Vencida · travada' : 'Vencida'}
                              </span>
                            )}
                            {venceAmanha && (
                              <span
                                title={`Vence amanhã (${new Date(q.valid_until).toLocaleDateString('pt-BR')}) — quer revalidar?`}
                                className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap bg-orange-100 text-orange-700"
                              >
                                <Clock size={9} /> Vence amanhã
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 text-right font-bold text-gray-900 text-sm whitespace-nowrap">
                          {fmt(q.total_final)}
                        </td>
                        <td className="px-3 py-3.5 text-right">
                          <div className="flex items-center justify-end gap-1">
                            {isAdmin && q.valid_until && (new Date(q.valid_until) < new Date() || venceAmanha) && (
                              <button
                                onClick={() => handleRequote(q.id, true)}
                                disabled={requotingId === q.id}
                                title={venceAmanha ? 'Revalidar agora (atualiza preço e renova validade antes de vencer)' : 'Atualizar para o preço vigente e renovar validade'}
                                className="p-1.5 rounded-lg text-gray-400 hover:text-green-600 hover:bg-green-50 transition-colors disabled:opacity-50"
                              >
                                <RefreshCw size={14} className={requotingId === q.id ? 'animate-spin' : ''} />
                              </button>
                            )}
                            {isAdmin && q.valid_until && new Date(q.valid_until) < new Date() && (
                              <button
                                onClick={() => handleTogglePriceLock(q.id, !q.price_locked)}
                                title={q.price_locked ? 'Destravar preço (voltar a reprecificar)' : 'Honrar preço antigo (travar)'}
                                className={`p-1.5 rounded-lg transition-colors ${
                                  q.price_locked ? 'text-blue-500 hover:bg-blue-50' : 'text-gray-400 hover:text-blue-500 hover:bg-blue-50'
                                }`}
                              >
                                <Lock size={14} />
                              </button>
                            )}
                            {hasRevisions && (
                              <button
                                onClick={() => setExpandedId(isExpanded ? null : q.id)}
                                className="p-1.5 rounded-lg text-gray-400 hover:text-weg-blue hover:bg-blue-50 transition-colors"
                                title="Histórico de revisões"
                              >
                                {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                              </button>
                            )}
                            {confirmDelete === q.id ? (
                              <div className="flex items-center gap-1">
                                <button
                                  onClick={() => handleDelete(q.id)}
                                  disabled={deletingId === q.id}
                                  className="text-xs font-bold text-white bg-red-500 hover:bg-red-600 px-2 py-1 rounded-lg disabled:opacity-50"
                                >
                                  {deletingId === q.id ? '…' : 'Sim'}
                                </button>
                                <button onClick={() => setConfirmDelete(null)} className="text-xs text-gray-400 hover:text-gray-600 px-1">Não</button>
                              </div>
                            ) : (
                              <button
                                onClick={() => setConfirmDelete(q.id)}
                                className="p-1.5 rounded-lg text-gray-300 hover:text-red-500 hover:bg-red-50 transition-colors"
                                title="Excluir"
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>

                      {/* Revision sub-rows (expandable) — de Rev 0 (original) até atual */}
                      {isExpanded && (() => {
                        const hasRev0 = revisoes.some(r => r.revisao === 0)
                        const displayRevisoes = hasRev0 ? revisoes : [
                          { revisao: 0, data: q.created_at, total_final: null, items: [], frete: null, _synthetic: true },
                          ...revisoes,
                        ]
                        return displayRevisoes.map((r, ri) => {
                          const isOriginal = r.revisao === 0
                          const isCurrent  = r.revisao === (kitData.revisao || 0)
                          const rModulo    = r.items?.find(i => /módulo|painel/i.test(i.label))
                          const rInversor  = r.items?.find(i => /inversor|micro/i.test(i.label))
                          const rCabos     = r.items?.filter(i => /cabo\s+cc/i.test(i.label)) || []
                          const rSurge     = r.items?.find(i => /surto|protetor/i.test(i.label))
                          const hasItems   = rModulo || rInversor

                          return (
                            <tr key={`${q.id}-rev-${ri}`} className={`border-b border-purple-100/50 ${isOriginal ? 'bg-amber-50/40' : 'bg-purple-50/40'}`}>
                              <td className="px-4 py-2.5 text-xs text-gray-500 pl-8 whitespace-nowrap">
                                {fmtDate(r.data)}
                                <span className="block text-[10px] text-gray-400">{fmtTime(r.data)}</span>
                              </td>
                              <td className="px-4 py-2.5">
                                <span className="font-mono text-xs text-gray-500">
                                  {kitData.numero_orcamento || ''}
                                </span>
                                {hasItems && (
                                  <div className="mt-1 md:hidden space-y-0.5">
                                    {rModulo && (
                                      <p className="text-[10px] text-purple-600 truncate max-w-[150px]">
                                        ☀️ {rModulo.produto} ×{rModulo.qty}
                                      </p>
                                    )}
                                    {rInversor && (
                                      <p className="text-[10px] text-purple-600 truncate max-w-[150px]">
                                        ⚡ {rInversor.produto} ×{rInversor.qty}
                                      </p>
                                    )}
                                  </div>
                                )}
                                {isOriginal && !hasItems && (
                                  <p className="mt-0.5 text-[10px] text-amber-600 italic md:hidden">cotação original</p>
                                )}
                              </td>
                              <td className="px-3 py-2.5 text-center">
                                {r._synthetic ? (
                                  <span className="text-xs font-bold text-amber-500 px-2 py-0.5">0</span>
                                ) : (
                                  <button
                                    onClick={() => setSelectedRevision({ quote: q, revision: r })}
                                    className="text-xs font-bold text-purple-600 hover:text-purple-800 hover:underline px-2 py-0.5 rounded transition-colors"
                                    title="Ver composição desta revisão"
                                  >
                                    {r.revisao}
                                  </button>
                                )}
                              </td>
                              <td className="px-4 py-2.5 hidden md:table-cell">
                                {hasItems ? (
                                  <div className="space-y-0.5">
                                    {rModulo && (
                                      <p className="text-[10px] text-gray-600 truncate max-w-[180px] flex items-center gap-1">
                                        <span>☀️</span>
                                        <span className="truncate">{rModulo.produto}</span>
                                        <span className="shrink-0 text-gray-400">×{rModulo.qty}</span>
                                      </p>
                                    )}
                                    {rInversor && (
                                      <p className="text-[10px] text-gray-600 truncate max-w-[180px] flex items-center gap-1">
                                        <span>⚡</span>
                                        <span className="truncate">{rInversor.produto}</span>
                                        <span className="shrink-0 text-gray-400">×{rInversor.qty}</span>
                                      </p>
                                    )}
                                    {rCabos.length > 0 && (
                                      <p className="text-[10px] text-gray-400">
                                        🔌 Cabos {rCabos.reduce((s, c) => s + (c.qty || 0), 0)}m
                                        {rSurge && ` · Surto ×${rSurge.qty}`}
                                      </p>
                                    )}
                                  </div>
                                ) : isOriginal ? (
                                  <span className="text-[10px] text-amber-400 italic">cotação original</span>
                                ) : (
                                  <span className="text-[10px] text-gray-300 italic">sem detalhes</span>
                                )}
                              </td>
                              <td className="px-4 py-2.5">
                                {isCurrent ? (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-green-100 text-green-700">Atual</span>
                                ) : isOriginal ? (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-700">Original</span>
                                ) : (
                                  <StatusBadge status="revisada" />
                                )}
                              </td>
                              <td className="px-4 py-2.5 text-right text-xs font-semibold text-gray-600 whitespace-nowrap">
                                {r.total_final != null ? fmt(r.total_final) : '—'}
                              </td>
                              <td className="px-3 py-2.5 text-center whitespace-nowrap">
                                {/* Comparar com a revisão anterior (mesmo modal do admin) */}
                                {ri > 0 && !r._synthetic && !displayRevisoes[ri - 1]._synthetic && (
                                  <button
                                    onClick={() => setCompareRevs({ a: displayRevisoes[ri - 1], b: r })}
                                    title={`Comparar com a Rev. ${displayRevisoes[ri - 1].revisao}`}
                                    className="p-1.5 rounded-lg text-gray-400 hover:text-amber-600 hover:bg-amber-50 transition-colors"
                                  >
                                    <GitCompare size={13} />
                                  </button>
                                )}
                                {!r._synthetic && (
                                  <button
                                    onClick={() => handlePrintRevision(q, r)}
                                    title="Imprimir esta revisão"
                                    className="p-1.5 rounded-lg text-gray-400 hover:text-weg-blue hover:bg-weg-blue/10 transition-colors"
                                  >
                                    <Printer size={13} />
                                  </button>
                                )}
                              </td>
                            </tr>
                          )
                        })
                      })()}
                    </>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      ))}

      {/* ── TODAS AS COTAÇÕES (ADMIN) TAB ── */}
      {activeTab === 'todos' && isAdmin && (
        <div className="space-y-4">

          {/* Search + Refresh */}
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
              <input
                type="text"
                placeholder="Buscar por cliente, empresa ou número da cotação…"
                value={adminSearch}
                onChange={e => setAdminSearch(e.target.value)}
                className="w-full pl-9 pr-9 py-2.5 border border-gray-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-violet-300 bg-white"
              />
              {adminSearch && (
                <button onClick={() => setAdminSearch('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                  <X size={14} />
                </button>
              )}
            </div>
            <button
              onClick={() => fetchAllQuotes()}
              className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-violet-600 px-4 py-2.5 rounded-xl border border-gray-200 hover:border-violet-300 bg-white shrink-0"
            >
              <RefreshCw size={14} /> Atualizar
            </button>
          </div>

          {/* Status filter pills */}
          <div className="flex gap-2 flex-wrap">
            {[
              { key: 'todas',               label: 'Todas' },
              { key: 'rascunho',            label: 'Rascunho' },
              { key: 'em_analise',          label: 'Em análise' },
              { key: 'aguardando_desconto', label: 'Desc. pendente' },
              { key: 'aprovada',            label: 'Aprovada' },
              { key: 'fechado',             label: 'Kit Fechado' },
              { key: 'implantado',          label: 'Implantando' },
              { key: 'faturado',            label: 'Faturado' },
              { key: 'em_transporte',       label: 'Em Transporte' },
              { key: 'perdida',             label: 'Perdida' },
            ].map(({ key, label }) => {
              const count = key === 'todas'
                ? allQuotes.length
                : allQuotes.filter(q => q.status === key).length
              const isActive = adminStatusFilter === key
              return (
                <button
                  key={key}
                  onClick={() => setAdminStatusFilter(key)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border-2 transition-colors ${
                    isActive
                      ? 'bg-violet-600 text-white border-violet-600'
                      : 'bg-white text-gray-500 border-gray-200 hover:border-violet-400'
                  }`}
                >
                  {label}
                  {count > 0 && (
                    <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${isActive ? 'bg-white/25 text-white' : 'bg-gray-100 text-gray-500'}`}>
                      {count}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          {/* View toggle + count */}
          {!allQuotesLoading && adminFilteredQuotes.length > 0 && (
            <div className="flex items-center justify-between">
              <p className="text-xs text-gray-400 px-1">
                Exibindo <strong className="text-gray-600">{adminFilteredQuotes.length}</strong> de <strong className="text-gray-600">{allQuotes.length}</strong> cotações
              </p>
              <div className="flex gap-1 bg-gray-100 p-1 rounded-lg shrink-0">
                <button
                  onClick={() => setAdminViewMode('cards')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${adminViewMode === 'cards' ? 'bg-white text-violet-600 shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}
                >
                  <LayoutGrid size={13} /> Cards
                </button>
                <button
                  onClick={() => setAdminViewMode('table')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${adminViewMode === 'table' ? 'bg-white text-violet-600 shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}
                >
                  <List size={13} /> Lista
                </button>
              </div>
            </div>
          )}

          {/* Content */}
          {allQuotesLoading ? (
            <div className="flex items-center justify-center py-20">
              <div className="w-8 h-8 border-4 border-violet-400 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : adminFilteredQuotes.length === 0 ? (
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm py-16 text-center">
              <Shield size={44} className="text-gray-200 mx-auto mb-3" />
              <h3 className="text-base font-semibold text-gray-500">
                {allQuotes.length === 0 ? 'Nenhuma cotação salva ainda' : 'Nenhuma cotação encontrada'}
              </h3>
              {adminSearch && <p className="text-sm text-gray-400 mt-1">Tente outros termos de busca.</p>}
            </div>

          ) : adminViewMode === 'cards' ? (
            /* ── CARDS VIEW ── */
            <div className="space-y-3">
              {adminFilteredQuotes.map(q => {
                const kd        = q.data || {}
                const qp        = q.profiles || {}
                const st        = STATUS_STYLE[q.status] || STATUS_STYLE.rascunho
                const Icon      = st.icon
                const revisoes  = kd.revisoes || []
                const isExp     = adminExpandedId === q.id
                const borderCls = getStatusBorderCls(q.status)
                return (
                  <div key={q.id} className={`bg-white rounded-2xl border border-gray-100 border-l-4 shadow-sm overflow-hidden hover:shadow-md transition-all ${borderCls}`}>
                    {/* Clickable main area */}
                    <div className="cursor-pointer" onClick={() => setSelectedQuote(q)}>
                      {/* Top: number + badges + icons */}
                      <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-2">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <span className="font-mono font-bold text-violet-700 text-sm">
                            {kd.numero_orcamento || q.id.slice(0, 8).toUpperCase()}
                          </span>
                          {(kd.revisao || 0) > 0 && (
                            <span className="bg-amber-100 text-amber-700 text-[10px] font-bold px-2 py-0.5 rounded-full">
                              Rev. {kd.revisao}
                            </span>
                          )}
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${st.cls}`}>
                            <Icon size={10} /> {st.label}
                          </span>
                          {q.desconto_pct > 0 && (
                            <span className="bg-green-100 text-green-700 text-[10px] font-bold px-2 py-0.5 rounded-full">
                              -{q.desconto_pct}% desc.
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-0.5 shrink-0" onClick={e => e.stopPropagation()}>
                          <span className="text-xs text-gray-400 whitespace-nowrap mr-1 hidden sm:inline">
                            {fmtDate(q.created_at)}, {fmtTime(q.created_at)}
                          </span>
                          <button
                            onClick={() => setSelectedQuote(q)}
                            title="Ver / Imprimir"
                            className="p-1.5 rounded-lg text-gray-400 hover:text-violet-600 hover:bg-violet-50 transition-colors"
                          >
                            <Printer size={14} />
                          </button>
                          {revisoes.length > 0 && (
                            <button
                              onClick={() => setAdminExpandedId(isExp ? null : q.id)}
                              title="Histórico de revisões"
                              className="p-1.5 rounded-lg text-gray-400 hover:text-violet-600 hover:bg-violet-50 transition-colors"
                            >
                              {isExp ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Bottom: client info + metrics */}
                      <div className="px-4 pb-3.5 flex items-end justify-between gap-4">
                        <div className="min-w-0">
                          <p className="font-bold text-gray-900 text-sm truncate">
                            {kd.clienteNome || qp.nome || q.nome_projeto || '—'}
                          </p>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1">
                            {qp.empresa && (
                              <span className="text-xs text-gray-500 flex items-center gap-1">
                                <Building2 size={11} className="shrink-0 text-gray-400" /> {qp.empresa}
                              </span>
                            )}
                            {qp.cnpj && <span className="text-xs text-gray-400 font-mono">{qp.cnpj}</span>}
                            {qp.telefone && (
                              <span className="text-xs text-gray-400 flex items-center gap-1">
                                <PhoneIcon size={10} /> {qp.telefone}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="flex items-end gap-5 shrink-0 text-right">
                          {q.kwp && (
                            <div>
                              <p className="text-[10px] text-gray-400 uppercase tracking-wide">kWp</p>
                              <p className="text-sm font-bold text-gray-700">{q.kwp}</p>
                            </div>
                          )}
                          {q.frete_nome && (
                            <div className="hidden sm:block">
                              <p className="text-[10px] text-gray-400 uppercase tracking-wide">Frete</p>
                              <p className="text-xs text-gray-500 max-w-[110px] truncate">{q.frete_nome}</p>
                            </div>
                          )}
                          <div>
                            <p className="text-[10px] text-gray-400 uppercase tracking-wide">Total</p>
                            <p className="text-base font-extrabold text-gray-900 whitespace-nowrap">{fmt(q.total_final)}</p>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Revision history (expandable) */}
                    {isExp && revisoes.length > 0 && (
                      <div className="border-t border-gray-100 bg-gray-50/70">
                        {revisoes.map((r, ri) => (
                          <div key={ri} className="flex items-center justify-between px-4 py-2.5 border-b border-gray-100 last:border-0 text-xs">
                            <div className="flex items-center gap-3 text-gray-500 min-w-0">
                              <span className="font-bold text-purple-600 shrink-0">Rev. {r.revisao}</span>
                              <span className="text-gray-400 shrink-0">{fmtDate(r.data)}</span>
                              {r.frete && <span className="text-gray-300 hidden sm:inline truncate max-w-[140px]">{r.frete}</span>}
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              {r.total_final != null && (
                                <span className="font-bold text-gray-700 whitespace-nowrap">{fmt(r.total_final)}</span>
                              )}
                              {ri > 0 && (
                                <button
                                  onClick={() => setCompareRevs({ a: revisoes[ri - 1], b: r })}
                                  title="Comparar com a revisão anterior"
                                  className="p-1 rounded text-gray-400 hover:text-amber-600 hover:bg-amber-50"
                                >
                                  <GitCompare size={12} />
                                </button>
                              )}
                              <button
                                onClick={() => handlePrintRevision(q, r)}
                                title="Imprimir esta revisão"
                                className="p-1 rounded text-gray-400 hover:text-violet-600 hover:bg-violet-50"
                              >
                                <Printer size={12} />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>

          ) : (
            /* ── TABLE VIEW ── */
            <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead>
                    <tr className="border-b border-gray-100 bg-violet-50/60">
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
                    {adminFilteredQuotes.map(q => {
                      const kd   = q.data || {}
                      const qp   = q.profiles || {}
                      const st   = STATUS_STYLE[q.status] || STATUS_STYLE.rascunho
                      const Icon = st.icon
                      const dotColor = STATUS_DOT_COLOR[q.status] || '#d1d5db'
                      return (
                        <tr
                          key={q.id}
                          className="border-b border-gray-50 hover:bg-violet-50/20 transition-colors cursor-pointer"
                          onClick={() => setSelectedQuote(q)}
                        >
                          <td className="px-4 py-3 whitespace-nowrap">
                            <span className="text-sm text-gray-600">{fmtDate(q.created_at)}</span>
                            <span className="block text-xs text-gray-400">{fmtTime(q.created_at)}</span>
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2">
                              <span className="w-1.5 h-6 rounded-full shrink-0" style={{ backgroundColor: dotColor }} />
                              <div>
                                <span className="font-mono font-bold text-violet-700 text-sm">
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
                              {kd.clienteNome || qp.nome || '—'}
                            </p>
                            {qp.empresa && (
                              <p className="text-xs text-gray-400 truncate max-w-[200px]">{qp.empresa}</p>
                            )}
                          </td>
                          <td className="px-4 py-3 hidden md:table-cell">
                            <span className="text-sm font-semibold text-gray-700">{q.kwp} kWp</span>
                          </td>
                          <td className="px-4 py-3">
                            <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold whitespace-nowrap ${st.cls}`}>
                              <Icon size={11} /> {st.label}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right font-bold text-gray-800 text-sm whitespace-nowrap">
                            {fmt(q.total_final)}
                          </td>
                          <td className="px-3 py-3" onClick={e => e.stopPropagation()}>
                            <button
                              onClick={() => setSelectedQuote(q)}
                              title="Ver / Imprimir"
                              className="p-1.5 rounded-lg text-gray-400 hover:text-violet-600 hover:bg-violet-50"
                            >
                              <Printer size={14} />
                            </button>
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
      )}

      {/* Detail Modal */}
      {selectedQuote && (
        <QuoteDetailModal
          quote={selectedQuote}
          todasCotacoes={[...quotes, ...allQuotes]}
          onClose={() => setSelectedQuote(null)}
          onLoadQuote={onLoadQuote}
          onStatusChange={handleStatusChange}
          onRefresh={activeTab === 'todos' ? fetchAllQuotes : fetchQuotes}
          onGoToFechados={async () => {
            await fetchQuotes(true)
            setActiveTab('fechados')
            setSelectedQuote(null)
          }}
        />
      )}

      {/* Revision Detail Modal */}
      {selectedRevision && (
        <RevisionDetailModal
          quote={selectedRevision.quote}
          revision={selectedRevision.revision}
          onClose={() => setSelectedRevision(null)}
        />
      )}
    </div>
    </>
  )
}
