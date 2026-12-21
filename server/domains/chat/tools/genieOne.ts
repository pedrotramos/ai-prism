import { GENIE_ONE_TOOL_FN_NAME } from './common.ts'

export function genieToolName(spaceId: string): string {
  return `genie__${spaceId}`.replace(/[^a-zA-Z0-9_-]/g, '_')
}

export function genieOneToolDef() {
  return {
    type: 'function',
    function: {
      name: GENIE_ONE_TOOL_FN_NAME,
      description:
        'Consulta os DADOS DE NEGÓCIO do workspace do usuário (tabelas do Unity Catalog e Genie ' +
        'Spaces) em linguagem natural — Genie traduz para SQL, executa e responde. Use SOMENTE ' +
        'quando responder exigir dados PRÓPRIOS do usuário/empresa que só existem nessas tabelas: ' +
        'métricas de vendas, receita, clientes, estoque, pipeline, uso de produto, números ' +
        'internos, etc.\n' +
        'NÃO USE (responda você mesmo, direto, SEM chamar esta tool) para: conhecimento geral, ' +
        'história, geografia, ciência, definições, cultura, atualidades, perguntas sobre pessoas ' +
        'públicas, tradução, redação, programação, matemática/cálculos, ou qualquer coisa que um ' +
        'assistente competente já sabe responder sem acessar um banco de dados. Ex.: "Quem ' +
        'descobriu o Brasil?", "Quanto é 2+2?", "O que é um data lakehouse?" → responda direto, ' +
        'JAMAIS chame o Genie One. Chamar esta tool para esse tipo de pergunta é um ERRO caro e ' +
        'lento. Na dúvida sobre se a pergunta é sobre os dados internos do usuário, responda ' +
        'direto; só recorra ao Genie One quando estiver claro que a resposta vive nas tabelas dele.\n' +
        'NUNCA chame esta tool para "testar conexão", "verificar disponibilidade" ou qualquer sondagem ' +
        'que não seja uma pergunta real de dados do usuário — não existe caso de uso de teste; se não há ' +
        'uma pergunta concreta sobre os dados internos para fazer, simplesmente NÃO chame a tool.',
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description:
              'Pergunta sobre os DADOS do workspace do usuário (não use para conhecimento geral).',
          },
        },
        required: ['question'],
      },
    },
  }
}
