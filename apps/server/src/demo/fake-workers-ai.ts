import type { DemoAccount } from './data';
import { fail, page, route } from './router';
import { daysAgo, daysAhead, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Workers AI model catalogue (`/accounts/{account_id}/ai/...`): about forty public models across tasks, their tasks
// and authors, one fine-tune on Northwind, and an input / output schema per model. Kite's credential has no Workers
// AI permission: every call answers 403 like Cloudflare does for a token without it. Models whose deprecation date
// has passed are listed only with `include_deprecated=true`. Prices are illustrative.
// ---------------------------------------------------------------------------------------

interface Seed {
  name: string;
  task: string;
  description: string;
  context?: number;
  fc?: boolean;
  lora?: boolean;
  beta?: boolean;
  /** Days from now to the planned deprecation; negative when already deprecated. */
  deprecates?: number;
  /** [unit, price] pairs in USD. */
  price?: Array<[string, number]>;
  age: number;
}

const TASKS: Record<string, string> = {
  'Text Generation': 'Family of generative text models, such as large language models (LLM), that can be adapted for a variety of natural language tasks.',
  'Text Embeddings': 'Feature extraction models transform raw data into numerical features that can be processed while preserving the information in the original dataset.',
  'Text-to-Image': 'Generates images from input text. These models can be used to generate and modify images based on text prompts.',
  'Automatic Speech Recognition': 'Automatic speech recognition (ASR) models convert a speech signal, typically an audio input, to text.',
  'Text-to-Speech': 'Text-to-Speech (TTS) is the task of generating natural sounding speech given text input.',
  'Image-to-Text': 'Image to text models output a text from a given image. Image captioning or optical character recognition can be considered as the most common applications.',
  Translation: 'Translation models convert a sequence of text from one language to another.',
  'Text Classification': 'Sentiment analysis or text classification is a common NLP task that classifies a text input into labels or classes.',
  Summarization: 'Summarization is the task of producing a shorter version of a document while preserving its important information.',
  'Object Detection': 'Object detection models can detect instances of objects like persons, faces, license plates, or others in an image.',
  'Image Classification': 'Image classification models take an image input and assigns it labels or classes.',
};

const PER_M_IN = 'per M input tokens';
const PER_M_OUT = 'per M output tokens';

const MODELS: Seed[] = [
  { name: '@cf/meta/llama-3.1-8b-instruct', task: 'Text Generation', description: 'The Meta Llama 3.1 collection of multilingual large language models is a collection of pretrained and instruction tuned generative models.', context: 7968, price: [[PER_M_IN, 0.282], [PER_M_OUT, 0.827]], age: 510 },
  { name: '@cf/meta/llama-3.1-8b-instruct-fast', task: 'Text Generation', description: '[Fast version] The Meta Llama 3.1 collection of multilingual large language models.', context: 128000, price: [[PER_M_IN, 0.045], [PER_M_OUT, 0.384]], age: 480 },
  { name: '@cf/meta/llama-3.1-70b-instruct', task: 'Text Generation', description: 'The Meta Llama 3.1 70B instruction tuned model, optimized for multilingual dialogue use cases.', context: 24000, price: [[PER_M_IN, 0.293], [PER_M_OUT, 2.253]], age: 500 },
  { name: '@cf/meta/llama-3.2-1b-instruct', task: 'Text Generation', description: 'The Llama 3.2 instruction-tuned text only models are optimized for multilingual dialogue use cases, including agentic retrieval and summarization.', context: 60000, price: [[PER_M_IN, 0.027], [PER_M_OUT, 0.201]], age: 420 },
  { name: '@cf/meta/llama-3.2-3b-instruct', task: 'Text Generation', description: 'The Llama 3.2 3B instruction-tuned model for multilingual dialogue, retrieval and summarization.', context: 80000, price: [[PER_M_IN, 0.051], [PER_M_OUT, 0.335]], age: 420 },
  { name: '@cf/meta/llama-3.2-11b-vision-instruct', task: 'Text Generation', description: 'The Llama 3.2-Vision instruction-tuned model is optimized for visual recognition, image reasoning, captioning, and answering general questions about an image.', context: 128000, lora: true, price: [[PER_M_IN, 0.049], [PER_M_OUT, 0.676]], age: 410 },
  { name: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', task: 'Text Generation', description: 'Llama 3.3 70B quantized to fp8 precision, optimized to be faster.', context: 24000, fc: true, price: [[PER_M_IN, 0.293], [PER_M_OUT, 2.253]], age: 360 },
  { name: '@cf/meta/llama-4-scout-17b-16e-instruct', task: 'Text Generation', description: 'Meta Llama 4 Scout is a 17 billion parameter model with 16 experts that is natively multimodal.', context: 131000, fc: true, price: [[PER_M_IN, 0.27], [PER_M_OUT, 0.85]], age: 240 },
  { name: '@cf/meta/llama-guard-3-8b', task: 'Text Generation', description: 'Llama Guard 3 is a Llama-3.1-8B pretrained model, fine-tuned for content safety classification.', context: 131072, price: [[PER_M_IN, 0.484], [PER_M_OUT, 0.03]], age: 400 },
  { name: '@cf/mistral/mistral-7b-instruct-v0.1', task: 'Text Generation', description: 'Instruct fine-tuned version of the Mistral-7b generative text model with 7 billion parameters.', context: 2824, lora: true, price: [[PER_M_IN, 0.11], [PER_M_OUT, 0.19]], age: 800 },
  { name: '@hf/mistral/mistral-7b-instruct-v0.2', task: 'Text Generation', description: 'The Mistral-7B-Instruct-v0.2 Large Language Model is an instruct fine-tuned version of Mistral-7B-v0.2.', context: 3072, lora: true, beta: true, age: 700 },
  { name: '@cf/mistralai/mistral-small-3.1-24b-instruct', task: 'Text Generation', description: 'Building upon Mistral Small 3, Mistral Small 3.1 adds state-of-the-art vision understanding and a context window of up to 128k tokens.', context: 128000, fc: true, price: [[PER_M_IN, 0.351], [PER_M_OUT, 0.555]], age: 260 },
  { name: '@cf/google/gemma-3-12b-it', task: 'Text Generation', description: 'Gemma 3 models are multimodal, handling text and image input and generating text output, with a large 128K context window.', context: 80000, lora: true, price: [[PER_M_IN, 0.345], [PER_M_OUT, 0.556]], age: 250 },
  { name: '@cf/google/gemma-7b-it-lora', task: 'Text Generation', description: 'This is a Gemma-7B base model that Cloudflare dedicates for inference with LoRA adapters.', context: 3500, lora: true, beta: true, age: 650 },
  { name: '@cf/qwen/qwq-32b', task: 'Text Generation', description: 'QwQ is the reasoning model of the Qwen series, capable of thinking and reasoning on hard problems.', context: 24000, lora: true, price: [[PER_M_IN, 0.66], [PER_M_OUT, 1]], age: 270 },
  { name: '@cf/qwen/qwen2.5-coder-32b-instruct', task: 'Text Generation', description: 'Qwen2.5-Coder is the latest series of code-specific Qwen large language models.', context: 32768, lora: true, price: [[PER_M_IN, 0.66], [PER_M_OUT, 1]], age: 280 },
  { name: '@cf/qwen/qwen3-30b-a3b-fp8', task: 'Text Generation', description: 'Qwen3 is the latest generation of large language models in the Qwen series, with dense and mixture-of-experts models.', context: 32768, fc: true, price: [[PER_M_IN, 0.051], [PER_M_OUT, 0.335]], age: 150 },
  { name: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', task: 'Text Generation', description: 'DeepSeek-R1-Distill-Qwen-32B is a model distilled from DeepSeek-R1 based on Qwen2.5.', context: 80000, price: [[PER_M_IN, 0.497], [PER_M_OUT, 4.881]], age: 300 },
  { name: '@cf/openai/gpt-oss-120b', task: 'Text Generation', description: 'OpenAI\'s open-weight model designed for powerful reasoning, agentic tasks, and versatile developer use cases.', context: 128000, fc: true, price: [[PER_M_IN, 0.35], [PER_M_OUT, 0.75]], age: 130 },
  { name: '@cf/openai/gpt-oss-20b', task: 'Text Generation', description: 'OpenAI\'s open-weight model for lower latency and local or specialized use cases.', context: 128000, fc: true, price: [[PER_M_IN, 0.2], [PER_M_OUT, 0.3]], age: 130 },
  { name: '@cf/ibm-granite/granite-4.0-h-micro', task: 'Text Generation', description: 'Granite 4.0 instruct models deliver strong instruction following and tool calling in a compact model.', context: 131000, fc: true, price: [[PER_M_IN, 0.017], [PER_M_OUT, 0.112]], age: 70 },
  { name: '@cf/microsoft/phi-2', task: 'Text Generation', description: 'Phi-2 is a Transformer-based model with a next-word prediction objective, trained on 1.4T tokens.', context: 2048, beta: true, deprecates: -40, age: 900 },
  { name: '@cf/tinyllama/tinyllama-1.1b-chat-v1.0', task: 'Text Generation', description: 'The TinyLlama project aims to pretrain a 1.1B Llama model on 3 trillion tokens.', context: 2048, beta: true, deprecates: -40, age: 880 },
  { name: '@hf/thebloke/deepseek-coder-6.7b-instruct-awq', task: 'Text Generation', description: 'Deepseek Coder is composed of a series of code language models, each trained from scratch on 2T tokens.', context: 4096, beta: true, deprecates: 45, age: 860 },
  { name: '@cf/baai/bge-base-en-v1.5', task: 'Text Embeddings', description: 'BAAI general embedding (Base) model that transforms any given text into a 768-dimensional vector.', context: 512, price: [[PER_M_IN, 0.067]], age: 800 },
  { name: '@cf/baai/bge-large-en-v1.5', task: 'Text Embeddings', description: 'BAAI general embedding (Large) model that transforms any given text into a 1024-dimensional vector.', context: 512, price: [[PER_M_IN, 0.204]], age: 800 },
  { name: '@cf/baai/bge-small-en-v1.5', task: 'Text Embeddings', description: 'BAAI general embedding (Small) model that transforms any given text into a 384-dimensional vector.', context: 512, price: [[PER_M_IN, 0.02]], age: 800 },
  { name: '@cf/baai/bge-m3', task: 'Text Embeddings', description: 'Multi-Functionality, Multi-Linguality, and Multi-Granularity embeddings model.', context: 60000, price: [[PER_M_IN, 0.012]], age: 330 },
  { name: '@cf/google/embeddinggemma-300m', task: 'Text Embeddings', description: 'EmbeddingGemma is a 300M parameter, state-of-the-art for its size, open embedding model from Google.', context: 2048, price: [[PER_M_IN, 0.012]], age: 90 },
  { name: '@cf/baai/bge-reranker-base', task: 'Text Classification', description: 'Different from an embedding model, a reranker uses question and document as input and directly outputs similarity.', context: 512, price: [[PER_M_IN, 0.003]], age: 300 },
  { name: '@cf/black-forest-labs/flux-1-schnell', task: 'Text-to-Image', description: 'FLUX.1 [schnell] is a 12 billion parameter rectified flow transformer capable of generating images from text descriptions.', price: [['per 512 by 512 tile', 0.0000528], ['per step', 0.0001056]], age: 330 },
  { name: '@cf/leonardo/lucid-origin', task: 'Text-to-Image', description: 'Lucid Origin from Leonardo.AI is their most adaptable and prompt-responsive model to date.', price: [['per 512 by 512 tile', 0.007]], age: 120 },
  { name: '@cf/stabilityai/stable-diffusion-xl-base-1.0', task: 'Text-to-Image', description: 'Diffusion-based text-to-image generative model by Stability AI. Generates and modifies images based on text prompts.', beta: true, age: 820 },
  { name: '@cf/bytedance/stable-diffusion-xl-lightning', task: 'Text-to-Image', description: 'SDXL-Lightning is a lightning-fast text-to-image generation model.', beta: true, age: 700 },
  { name: '@cf/lykon/dreamshaper-8-lcm', task: 'Text-to-Image', description: 'Stable Diffusion model that has been fine-tuned to be better at photorealism without sacrificing range.', age: 690 },
  { name: '@cf/openai/whisper', task: 'Automatic Speech Recognition', description: 'Whisper is a general-purpose speech recognition model, trained on a large dataset of diverse audio.', price: [['per audio minute', 0.0005]], age: 820 },
  { name: '@cf/openai/whisper-large-v3-turbo', task: 'Automatic Speech Recognition', description: 'Whisper is a pre-trained model for automatic speech recognition and speech translation.', price: [['per audio minute', 0.0005]], age: 400 },
  { name: '@cf/deepgram/nova-3', task: 'Automatic Speech Recognition', description: 'Transcribe audio using Deepgram\'s speech-to-text model.', price: [['per audio minute', 0.0052]], age: 140 },
  { name: '@cf/myshell-ai/melotts', task: 'Text-to-Speech', description: 'MeloTTS is a high-quality multi-lingual text-to-speech library by MyShell.ai.', price: [['per audio minute', 0.0002]], age: 360 },
  { name: '@cf/deepgram/aura-1', task: 'Text-to-Speech', description: 'Aura is a context-aware text-to-speech (TTS) model that applies natural pacing, expressiveness, and fillers.', price: [['per 1k characters', 0.015]], age: 140 },
  { name: '@cf/llava-hf/llava-1.5-7b-hf', task: 'Image-to-Text', description: 'LLaVA is an open-source chatbot trained by fine-tuning LLaMA/Vicuna on GPT-generated multimodal instruction-following data.', beta: true, age: 680 },
  { name: '@cf/unum/uform-gen2-qwen-500m', task: 'Image-to-Text', description: 'UForm-Gen is a small generative vision-language model primarily designed for image captioning and visual question answering.', beta: true, age: 680 },
  { name: '@cf/meta/m2m100-1.2b', task: 'Translation', description: 'Multilingual encoder-decoder (seq-to-seq) model trained for many-to-many multilingual translation.', price: [[PER_M_IN, 0.342], [PER_M_OUT, 0.342]], age: 820 },
  { name: '@cf/huggingface/distilbert-sst-2-int8', task: 'Text Classification', description: 'Distilled BERT model that was finetuned on SST-2 for sentiment classification.', price: [[PER_M_IN, 0.026]], age: 820 },
  { name: '@cf/facebook/bart-large-cnn', task: 'Summarization', description: 'BART is a transformer encoder-encoder (seq2seq) model with a bidirectional encoder and an autoregressive decoder.', beta: true, age: 700 },
  { name: '@cf/facebook/detr-resnet-50', task: 'Object Detection', description: 'DEtection TRansformer (DETR) model trained end-to-end on COCO 2017 object detection.', beta: true, age: 820 },
  { name: '@cf/microsoft/resnet-50', task: 'Image Classification', description: '50 layers deep image classification CNN trained on more than 1M images from ImageNet.', price: [['per M images', 2.51]], age: 820 },
];

const AUTHORS: Record<string, string> = {
  meta: 'Meta builds the Llama family of open models.', mistral: 'Mistral AI builds open-weight language models.', mistralai: 'Mistral AI builds open-weight language models.',
  google: 'Google DeepMind builds the Gemma family of open models.', qwen: 'Alibaba Cloud\'s Qwen team.', 'deepseek-ai': 'DeepSeek builds reasoning and code models.',
  openai: 'OpenAI builds the GPT and Whisper models.', 'ibm-granite': 'IBM\'s Granite family of enterprise models.', microsoft: 'Microsoft Research.',
  tinyllama: 'The TinyLlama project.', thebloke: 'Quantized community builds.', baai: 'Beijing Academy of Artificial Intelligence.',
  'black-forest-labs': 'Black Forest Labs builds the FLUX image models.', leonardo: 'Leonardo.AI builds image generation models.', stabilityai: 'Stability AI builds Stable Diffusion.',
  bytedance: 'ByteDance research.', lykon: 'Community fine-tunes of Stable Diffusion.', deepgram: 'Deepgram builds speech-to-text and text-to-speech models.',
  'myshell-ai': 'MyShell builds open voice models.', 'llava-hf': 'LLaVA multimodal models.', unum: 'Unum builds compact multimodal models.', huggingface: 'Hugging Face.',
  facebook: 'Meta AI research models.',
};

const authorOf = (name: string) => name.split('/')[1]!;
const taskRecord = (name: string) => ({ id: uuid(`ai-task:${name}`), name, description: TASKS[name] ?? '' });

function model(seed: Seed) {
  const properties: Array<{ property_id: string; value: unknown }> = [];
  if (seed.context) properties.push({ property_id: 'context_window', value: String(seed.context) });
  if (seed.price) properties.push({ property_id: 'price', value: seed.price.map(([unit, price]) => ({ unit, price, currency: 'USD' })) });
  if (seed.fc) properties.push({ property_id: 'function_calling', value: 'true' });
  if (seed.lora) properties.push({ property_id: 'lora', value: 'true' });
  if (seed.beta) properties.push({ property_id: 'beta', value: 'true' });
  if (seed.deprecates !== undefined) properties.push({ property_id: 'planned_deprecation_date', value: (seed.deprecates < 0 ? daysAgo(-seed.deprecates) : daysAhead(seed.deprecates)).slice(0, 10) });
  properties.push({ property_id: 'info', value: `https://developers.cloudflare.com/workers-ai/models/${seed.name.split('/').at(-1)}/` });
  if (authorOf(seed.name) === 'meta') properties.push({ property_id: 'terms', value: 'https://github.com/meta-llama/llama-models/blob/main/models/llama3_1/LICENSE' });
  return {
    id: uuid(`ai-model:${seed.name}`), source: seed.name.startsWith('@hf/') ? 2 : 1, name: seed.name, description: seed.description,
    task: taskRecord(seed.task), created_at: daysAgo(seed.age).replace('T', ' ').slice(0, 19), tags: [], properties,
  };
}

/** Kite's token has no Workers AI permission. */
function guard(account: DemoAccount): void {
  if (account.key === 'kite') fail(403, 10000, 'Authentication error');
}

const deprecated = (seed: Seed) => seed.deprecates !== undefined && seed.deprecates < 0;

/** A plausible JSON schema for a model's input and output, after its task. */
function schemaFor(seed: Seed) {
  const text = (description: string) => ({ type: 'string', description });
  switch (seed.task) {
    case 'Text Generation': {
      const common = {
        max_tokens: { type: 'integer', default: 256, description: 'The maximum number of tokens to generate in the response.' },
        temperature: { type: 'number', default: 0.6, minimum: 0, maximum: 5, description: 'Controls the randomness of the output.' },
        stream: { type: 'boolean', default: false, description: 'If true, the response will be streamed back incrementally using SSE.' },
        ...(seed.lora ? { lora: text('Name of the LoRA (Low-Rank Adaptation) model to fine-tune the base model.') } : {}),
      };
      const messages = { type: 'array', items: { type: 'object', properties: { role: text('The role of the message sender (e.g. user, assistant, system, tool).'), content: text('The content of the message.') }, required: ['role', 'content'] } };
      return {
        input: {
          type: 'object', description: 'Prompt or messages', additionalProperties: false,
          oneOf: [
            { title: 'Prompt', properties: { prompt: { ...text('The input text prompt for the model to generate a response.'), minLength: 1 }, ...common }, required: ['prompt'] },
            { title: 'Messages', properties: { messages, ...(seed.fc ? { tools: { type: 'array', description: 'A list of tools available for the assistant to use.', items: { type: 'object' } } } : {}), ...common }, required: ['messages'] },
          ],
        },
        output: {
          type: 'object', description: 'Generated text', additionalProperties: false,
          properties: {
            response: text('The generated text response from the model'),
            usage: { type: 'object', properties: { prompt_tokens: { type: 'number' }, completion_tokens: { type: 'number' }, total_tokens: { type: 'number' } } },
            ...(seed.fc ? { tool_calls: { type: 'array', description: 'An array of tool calls requests made during the response generation', items: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } } } } } : {}),
          },
        },
      };
    }
    case 'Text Embeddings':
      return {
        input: { type: 'object', description: 'Text to embed', additionalProperties: false, properties: { text: { oneOf: [text('The text to embed'), { type: 'array', items: { type: 'string' }, maxItems: 100 }] }, pooling: { type: 'string', enum: ['mean', 'cls'], default: 'mean' } }, required: ['text'] },
        output: { type: 'object', description: 'Embedding vectors', additionalProperties: false, properties: { shape: { type: 'array', items: { type: 'number' } }, data: { type: 'array', items: { type: 'array', items: { type: 'number' } } } } },
      };
    case 'Text-to-Image':
      return {
        input: { type: 'object', description: 'Image prompt', additionalProperties: false, properties: { prompt: { ...text('A text description of the image you want to generate.'), minLength: 1, maxLength: 2048 }, steps: { type: 'integer', default: 4, maximum: 8 }, seed: { type: 'integer', minimum: 0 } }, required: ['prompt'] },
        output: { type: 'object', description: 'Generated image', additionalProperties: false, properties: { image: text('The generated image in Base64 format.') } },
      };
    case 'Automatic Speech Recognition':
      return {
        input: { type: 'object', description: 'Audio', additionalProperties: false, properties: { audio: text('Base64 encoded value of the audio data.'), language: text('The language of the audio being transcribed or translated.') }, required: ['audio'] },
        output: { type: 'object', description: 'Transcription', additionalProperties: true, properties: { text: text('The complete transcription of the audio.'), word_count: { type: 'number' }, vtt: { type: 'string' } } },
      };
    case 'Text-to-Speech':
      return {
        input: { type: 'object', description: 'Text to speak', additionalProperties: false, properties: { prompt: { ...text('A text description of the audio you want to generate'), minLength: 1 }, lang: { type: 'string', default: 'en' } }, required: ['prompt'] },
        output: { type: 'object', description: 'Audio', additionalProperties: false, properties: { audio: text('The generated audio in MP3 format, base64-encoded') } },
      };
    default:
      return {
        input: { type: 'object', description: `${seed.task} input`, additionalProperties: true, properties: { text: text('Input text'), image: { type: 'array', items: { type: 'number' }, description: 'Image bytes' } } },
        output: { type: 'object', description: `${seed.task} output`, additionalProperties: true },
      };
  }
}

const FINETUNES: Record<string, unknown[]> = {
  northwind: [{
    id: uuid('ai-finetune:northwind:support-tone'), name: 'support-tone-lora', model: '@cf/mistral/mistral-7b-instruct-v0.1',
    description: 'Northwind customer-support tone, trained on 4k resolved tickets', created_at: daysAgo(34), modified_at: daysAgo(12),
  }],
};

export function registerWorkersAiRoutes(): void {
  route('GET', '/accounts/:accountId/ai/models/search', (req) => {
    guard(req.account);
    const q = req.query;
    const search = q.get('search')?.toLowerCase();
    const task = q.get('task')?.toLowerCase();
    const author = q.get('author')?.toLowerCase();
    const items = MODELS.filter((seed) =>
      (q.get('include_deprecated') === 'true' || !deprecated(seed))
      && (q.get('hide_experimental') !== 'true' || !seed.beta)
      && (!task || seed.task.toLowerCase() === task)
      && (!author || authorOf(seed.name) === author)
      && (!search || seed.name.toLowerCase().includes(search) || seed.description.toLowerCase().includes(search)));
    return page(items.map(model), q, 100);
  });
  route('GET', '/accounts/:accountId/ai/models/schema', (req) => {
    guard(req.account);
    const name = req.query.get('model');
    const seed = MODELS.find((item) => item.name === name);
    if (!seed) fail(400, 5007, `No such model ${name ?? ''}`.trim());
    return schemaFor(seed);
  });
  route('GET', '/accounts/:accountId/ai/tasks/search', (req) => {
    guard(req.account);
    return Object.keys(TASKS).map(taskRecord);
  });
  route('GET', '/accounts/:accountId/ai/authors/search', (req) => {
    guard(req.account);
    return [...new Set(MODELS.map((seed) => authorOf(seed.name)))].map((name) => ({ id: uuid(`ai-author:${name}`), name, description: AUTHORS[name] ?? '' }));
  });
  route('GET', '/accounts/:accountId/ai/finetunes', (req) => {
    guard(req.account);
    return FINETUNES[req.account.key] ?? [];
  });
}
