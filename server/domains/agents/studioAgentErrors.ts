// The user-facing text of a Studio run that did not succeed (design-agents §6.10), in pt, en and es. The routes send the code and this text;
// a message that was thrown (it can carry a host, a path or a query) is logged and never sent. An unknown code falls back to the generic line.
export type Lang = 'pt' | 'en' | 'es'
export const LANGS: readonly Lang[] = ['pt', 'en', 'es']

const CATALOG: Record<string, Record<Lang, string>> = {
  approval_timeout: {
    pt: 'O agente esperou demais por uma aprovação e a execução foi encerrada. Tente de novo e responda ao pedido de aprovação mais cedo.',
    en: 'The agent waited too long for an approval and the run was stopped. Try again and answer the approval request sooner.',
    es: 'El agente esperó demasiado una aprobación y la ejecución se detuvo. Inténtalo de nuevo y responde antes a la solicitud de aprobación.',
  },
  approval_cap: {
    pt: 'O agente pediu mais aprovações do que o limite de uma execução e foi interrompido antes de enviar qualquer coisa.',
    en: 'The agent asked for more approvals than one run allows and was stopped before sending anything.',
    es: 'El agente pidió más aprobaciones de las que permite una ejecución y se detuvo antes de enviar nada.',
  },
  run_deadline: {
    pt: 'O tempo total disponível para esta execução acabou, contando as esperas por aprovação. Tente de novo com uma tarefa menor.',
    en: 'The total time available for this run ran out, counting the waits for approval. Try again with a smaller task.',
    es: 'Se agotó el tiempo total disponible para esta ejecución, contando las esperas por aprobación. Inténtalo de nuevo con una tarea más pequeña.',
  },
  run_timeout: {
    pt: 'A execução passou do tempo máximo de trabalho do agente e foi encerrada.',
    en: 'The run went over the maximum working time of the agent and was stopped.',
    es: 'La ejecución superó el tiempo máximo de trabajo del agente y se detuvo.',
  },
  node_timeout: {
    pt: 'Uma etapa do agente demorou mais do que o permitido e a execução foi encerrada.',
    en: 'One step of the agent took longer than allowed and the run was stopped.',
    es: 'Un paso del agente tardó más de lo permitido y la ejecución se detuvo.',
  },
  rejected: {
    pt: 'Você recusou o envio pedido pelo agente, então a execução terminou sem enviar nada.',
    en: 'You declined the send the agent asked for, so the run ended without sending anything.',
    es: 'Rechazaste el envío que pidió el agente, así que la ejecución terminó sin enviar nada.',
  },
  invalid_graph: {
    pt: 'O fluxo deste agente não é válido e não pode ser executado. Peça a quem o criou para corrigir e publicar de novo.',
    en: 'This agent flow is not valid and cannot run. Ask its creator to fix it and publish again.',
    es: 'El flujo de este agente no es válido y no se puede ejecutar. Pide a quien lo creó que lo corrija y lo publique de nuevo.',
  },
  agents_disabled: {
    pt: 'Os agentes foram desativados por um administrador, então esta execução não foi iniciada.',
    en: 'Agents were turned off by an administrator, so this run was not started.',
    es: 'Los agentes fueron desactivados por un administrador, así que esta ejecución no se inició.',
  },
  model_not_found: {
    pt: 'O modelo deste passo não está disponível neste workspace. Escolha outro modelo no passo ou peça a um administrador para habilitá-lo.',
    en: 'The model of this step is not available in this workspace. Pick another model in the step or ask an administrator to enable it.',
    es: 'El modelo de este paso no está disponible en este workspace. Elige otro modelo en el paso o pide a un administrador que lo habilite.',
  },
  model_permission_denied: {
    pt: 'Você não tem permissão para usar o modelo deste passo. Peça acesso ao endpoint do modelo ou escolha outro modelo.',
    en: 'You do not have permission to use the model of this step. Ask for access to the model endpoint or pick another model.',
    es: 'No tienes permiso para usar el modelo de este paso. Pide acceso al endpoint del modelo o elige otro modelo.',
  },
  model_rate_limited: {
    pt: 'O modelo deste passo atingiu o limite de uso agora. Aguarde um pouco e tente de novo.',
    en: 'The model of this step hit its usage limit right now. Wait a moment and try again.',
    es: 'El modelo de este paso alcanzó su límite de uso en este momento. Espera un poco e inténtalo de nuevo.',
  },
  model_timeout: {
    pt: 'O modelo deste passo demorou demais para responder. Tente de novo ou use um prompt menor.',
    en: 'The model of this step took too long to answer. Try again or use a shorter prompt.',
    es: 'El modelo de este paso tardó demasiado en responder. Inténtalo de nuevo o usa un prompt más corto.',
  },
  model_bad_request: {
    pt: 'O modelo recusou a requisição deste passo. Revise o prompt e as opções do passo ou escolha outro modelo.',
    en: 'The model rejected the request of this step. Review the prompt and the options of the step or pick another model.',
    es: 'El modelo rechazó la solicitud de este paso. Revisa el prompt y las opciones del paso o elige otro modelo.',
  },
  model_error: {
    pt: 'O serviço do modelo deste passo falhou. Tente novamente em instantes.',
    en: 'The model service of this step failed. Please try again in a moment.',
    es: 'El servicio del modelo de este paso falló. Inténtalo de nuevo en unos instantes.',
  },
  node_failed: {
    pt: 'Um passo do agente falhou e a execução foi encerrada. Veja qual passo está marcado com erro.',
    en: 'A step of the agent failed and the run was stopped. Check which step is marked with an error.',
    es: 'Un paso del agente falló y la ejecución se detuvo. Revisa qué paso está marcado con error.',
  },
  internal_error: {
    pt: 'Algo deu errado ao executar o agente. Tente novamente em instantes.',
    en: 'Something went wrong while running the agent. Please try again in a moment.',
    es: 'Algo salió mal al ejecutar el agente. Inténtalo de nuevo en unos instantes.',
  },
}

export const RUN_ERROR_CODES: readonly string[] = Object.keys(CATALOG)

export const asLang = (v: unknown): Lang => (v === 'en' || v === 'es' || v === 'pt' ? v : 'pt')

export function runErrorMessage(code: string | undefined, lang: Lang | string = 'pt'): string {
  const l = asLang(lang)
  return (code && CATALOG[code]?.[l]) || CATALOG.internal_error![l]
}
