// Workers AI's tasks, as `env.AI.models()` names them (recorded from Cloudflare: drills/ai-record.ts).
export const AI_TASKS = {
  'Automatic Speech Recognition': {
    id: 'dfce1c48-2a81-462e-a7fd-de97ce985207',
    description:
      'Automatic speech recognition (ASR) models convert a speech signal, typically an audio input, to text.',
  },
  'Image Classification': {
    id: '00cd182b-bf30-4fc4-8481-84a3ab349657',
    description:
      'Image classification models take an image input and assigns it labels or classes.',
  },
  'Image-to-Text': {
    id: '882a91d1-c331-4eec-bdad-834c919942a8',
    description:
      'Image to text models output a text from a given image. Image captioning or optical character recognition can be considered as the most common applications of image to text.',
  },
  'Multimodal Embeddings': {
    id: 'e8fd402c-337b-4c7a-b6f8-5f596805378b',
    description:
      'Multimodal embeddings represent data from different sources, like text and images, in a shared vector space, enabling semantic understanding across modalities.',
  },
  'Text Classification': {
    id: '19606750-23ed-4371-aab2-c20349b53a60',
    description:
      'Sentiment analysis or text classification is a common NLP task that classifies a text input into labels or classes.',
  },
  'Text Embeddings': {
    id: '0137cdcf-162a-4108-94f2-1ca59e8c65ee',
    description:
      'Feature extraction models transform raw data into numerical features that can be processed while preserving the information in the original dataset. These models are ideal as part of building vector search applications or Retrieval Augmented Generation workflows with Large Language Models (LLM).',
  },
  'Text Generation': {
    id: 'c329a1f9-323d-4e91-b2aa-582dd4188d34',
    description:
      'Family of generative text models, such as large language models (LLM), that can be adapted for a variety of natural language tasks.',
  },
  'Text-to-Image': {
    id: '3d6e1f35-341b-4915-a6c8-9a7142a9033a',
    description:
      'Generates images from input text. These models can be used to generate and modify images based on text prompts.',
  },
  'Text-to-Speech': {
    id: 'b52660a1-9a95-4ab2-8b1d-f232be34604a',
    description:
      'Text-to-Speech (TTS) is the task of generating natural sounding speech given text input. TTS models can be extended to have a single model that generates speech for multiple speakers and multiple languages.',
  },
  Translation: {
    id: 'f57d07cb-9087-487a-bbbf-bc3e17fecc4b',
    description:
      'Translation models convert a sequence of text from one language to another.',
  },
  'Voice Activity Detection': {
    id: '0811effd-24c2-4e38-bf2d-d7f06f6421cb',
    description: null,
  },
} as const;
export type AiTask = keyof typeof AI_TASKS;
