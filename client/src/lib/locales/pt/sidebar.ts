// Portuguese (pt-BR) UI catalog — sidebar: sidebar and history page.
// Namespaces owned by this file: sidebar.*, history.*, pins.*.
// Same keys in pt/, en/ and es/; merged by ../index.ts (see ../catalogs.test.ts).
import type en from '../en/sidebar.ts'

// Typed against the EN catalog: a key missing here (or not in EN) is a type error.
const catalog: Record<keyof typeof en, string> = {
  // sidebar
  'sidebar.projectCollapse': 'Recolher {name}',
  'sidebar.projectExpand': 'Expandir {name}',
  'sidebar.newChat': 'Nova conversa',
  'sidebar.home': 'Início (nova conversa)',
  'sidebar.history': 'Histórico',
  'sidebar.today': 'HOJE',
  'sidebar.yesterday': 'ONTEM',
  'sidebar.poweredBy': 'Powered by Databricks Unity Gateway',
  'sidebar.expand': 'Expandir barra lateral',
  'sidebar.pin': 'Fixar barra lateral',
  'sidebar.empty': 'Nenhuma conversa ainda.',
  'sidebar.deleting': 'Excluindo…',
  'sidebar.rename': 'Renomear',
  'sidebar.search': 'Buscar conversas',
  'sidebar.costs': 'Custos',
  'sidebar.observability': 'Observabilidade',
  'sidebar.close': 'Fechar barra lateral',
  'sidebar.navLabel': 'Conversas',
  'sidebar.drawerLabel': 'Navegação',
  'sidebar.emptyHint': 'Suas conversas aparecem aqui.',
  'sidebar.startFirst': 'Começar a primeira conversa',
  'sidebar.renameChat': 'Renomear “{title}”',
  'sidebar.deleteChat': 'Excluir “{title}”',
  'sidebar.account': 'Conectado como {email}',
  'sidebar.accountMenu': 'Menu da conta',
  'sidebar.loading': 'Carregando conversas',
  'sidebar.temporary': 'Temporário',
  'sidebar.temporaryHint': 'Chat temporário: não é salvo e é apagado quando você sai',
  'sidebar.loadingConversation': 'Carregando conversa',

  // history page
  'history.back': 'Voltar para a conversa',
  'history.searchPlaceholder': 'Buscar por assunto (busca semântica)…',
  'history.selectAll': 'Selecionar tudo',
  'history.sortNewest': 'Mais novos',
  'history.sortOldest': 'Mais antigos',
  'history.deleteSelected': 'Excluir {n} selecionada',
  'history.deleteSelectedPlural': 'Excluir {n} selecionadas',
  'history.searching': 'Buscando…',
  'history.noResults': 'Nenhum chat relacionado encontrado.',
  'history.searchLabel': 'Buscar conversas',
  'history.clearSearch': 'Limpar busca',
  'history.selectRow': 'Selecionar “{title}”',
  'history.sortLabel': 'Ordenar conversas',
  'history.emptyTitle': 'Nenhuma conversa ainda',
  'history.emptyHint': 'Comece uma conversa e ela aparece aqui, pronta para ser buscada.',
  'history.noResultsHint': 'Tente outras palavras ou limpe a busca para ver todas as conversas.',

  // shell revamp
  'sidebar.spendMonth': 'Gasto em {month}',
  'sidebar.spendNote': 'Estimativa a preço de lista: respostas mais overhead, neste mês civil',
  'sidebar.spendError': 'Não foi possível carregar o gasto.',
  'sidebar.spendStale': 'Desatualizado.',
  'sidebar.spendRetry': 'Tentar de novo',
  'sidebar.sharedWithMe': 'Compartilhados comigo',
  'sidebar.sharedFrom': 'de {name}',
  // pins (F1)
  'pins.pin': 'Fixar',
  'pins.unpin': 'Desafixar',
  'pins.pinAria': 'Fixar {title}',
  'pins.unpinAria': 'Desafixar {title}',
  'pins.group': 'Fixados',
  'pins.filter': 'Fixados',
  'pins.emptyFilter': 'Nada fixado ainda',
  'pins.emptyFilterHint': 'Use o alfinete de um cartão para mantê-lo aqui.',
  'pins.errorLimit': 'Você pode fixar até 50 de cada tipo. Desafixe um antes.',
  'pins.errorGeneric': 'Não foi possível atualizar o item fixado. Tente de novo.',
  'pins.kindProject': 'Projeto',
}

export default catalog
