import { execStatement } from '../../../warehouse.ts'
import { pythonUdfDDL } from '../../../../shared/pythonUdf.ts'
import { IMAGE_TOOL_FN_NAME, PYTHON_TOOL_FN_NAME, WEB_FETCH_TOOL_FN_NAME, WEB_SEARCH_TOOL_FN_NAME, pythonFqName } from './common.ts'

let builtinReady = false

export async function ensureBuiltinPythonTool(token: string): Promise<void> {
  if (builtinReady) return
  // The DDL lives in shared/pythonUdf.ts so the deploy-time bundle job and this
  // lazy runtime provisioning stay byte-for-byte identical.
  await execStatement(token, pythonUdfDDL(pythonFqName()))
  builtinReady = true
}

export function pythonToolDef() {
  return {
    type: 'function',
    function: {
      name: PYTHON_TOOL_FN_NAME,
      description:
        'Executa código Python para cálculos que exigem precisão exata (aritmética, álgebra, ' +
        'estatística, datas). Sempre prefira esta tool a calcular de cabeça quando o resultado ' +
        'numérico importa. Defina uma variável "result" com a resposta final, ou use print(). ' +
        'A PRIMEIRA linha do código DEVE ser um comentário curto (#) que descreve o passo, escrito ' +
        'no MESMO IDIOMA do usuário — ele vira o rótulo visível deste passo na interface.',
      parameters: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description:
              'Código Python a executar. Comece com um comentário curto (#) no idioma do usuário ' +
              'descrevendo o passo (ex.: "# Receita mensal — apenas meses completos"), pois ele é ' +
              'usado como rótulo do passo na UI.',
          },
        },
        required: ['code'],
      },
    },
  }
}

export function imageToolDef() {
  return {
    type: 'function',
    function: {
      name: IMAGE_TOOL_FN_NAME,
      description:
        'Gera uma imagem a partir de uma descrição textual (text-to-image). Use quando o usuário ' +
        'pedir EXPLICITAMENTE para criar/gerar/desenhar uma imagem, ilustração, foto, logo, ícone ou ' +
        'arte. NÃO use para buscar imagens existentes nem para editar um arquivo anexado. Escreva o ' +
        'prompt em INGLÊS e o mais descritivo possível (assunto, estilo, composição, iluminação, ' +
        'cores, enquadramento) — modelos de imagem respondem muito melhor a prompts ricos em inglês, ' +
        'independentemente do idioma do usuário. Após a tool retornar, insira a imagem na resposta ' +
        'com um bloco ```prism-block``` do tipo "image" (o servidor te dará o id).',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description:
              'Descrição detalhada da imagem, em inglês. Ex.: "A futuristic data center at night, ' +
              'rows of glowing server racks, cool blue and teal lighting, cinematic wide shot, ' +
              'volumetric fog, photorealistic".',
          },
        },
        required: ['prompt'],
      },
    },
  }
}

export function webSearchToolDef() {
  return {
    type: 'function',
    function: {
      name: WEB_SEARCH_TOOL_FN_NAME,
      description:
        'Busca informações públicas e ATUAIS na web (fatos recentes, cotações, indicadores, ' +
        'eventos, lançamentos, dados que mudam com o tempo ou que sejam posteriores ao seu ' +
        'conhecimento). Use SEMPRE que precisar de um número ou fato que deva refletir o mundo ' +
        'real hoje — em vez de estimar de memória — em qualquer tipo de resposta (conversa, ' +
        'apresentação ou documento). Cada resultado traz uma URL de fonte: cite a fonte e a data ' +
        'ao usar o dado. Prefira várias buscas específicas a uma genérica. ' +
        'Não inclua na consulta dados internos, nomes de clientes ou conteúdo de anexos: a consulta sai do workspace para o provedor de busca.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Consulta de busca, específica e no idioma do assunto. Ex.: "taxa Selic Copom decisão agosto 2026".',
          },
          limit: { type: 'integer', description: 'Número de resultados (padrão 5, máximo 10).' },
        },
        required: ['query'],
      },
    },
  }
}

export function webFetchToolDef() {
  return {
    type: 'function',
    function: {
      name: WEB_FETCH_TOOL_FN_NAME,
      description:
        'Abre e lê o conteúdo real de uma página pública encontrada na web. Use depois de web_search ' +
        'para confirmar os fatos no documento original; snippets de busca não equivalem à leitura da página. ' +
        'Retorna texto legível, título, URL final e indica se o conteúdo foi truncado.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL HTTP/HTTPS pública a abrir.' },
          max_chars: { type: 'integer', description: 'Máximo de caracteres retornados (padrão 30000, máx. 60000).' },
        },
        required: ['url'],
      },
    },
  }
}

// --- Unity Catalog Function discovery (for user-selectable "extra" tools) ---
