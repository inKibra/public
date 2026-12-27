# AI providers

`env.AI` on Cell is Cloudflare's `Ai` binding over the fleet's AI
(`cloudflare/ai/`; how it was built and tested is in
[environments.md](environments.md), "AI"). This page is how to configure
it: each provider's fields, credentials and limits, how a call is routed,
and how to check it works.

**The catalog and its credentials are the fleet's, not an app's.** As on
Cloudflare, an app binds AI by name and holds nothing else:
`{ "$binding": "ai" }` in a Worker's bindings, Wrangler's
`"ai": { "binding": "AI" }`, or an upload's `ai` binding. The fleet
declares the catalog once, in its capabilities
([environments.md](environments.md), "The node's capabilities"), and the
node runs it with credentials only the node holds; the binding reaches it
through the node. A binding that carries providers or credentials is
refused. The catalog's type is `AiSpec` in `cloudflare/ai/types.ts`:

```jsonc
// capabilities.json: cell capabilities set --fleet F --file capabilities.json --secrets values.json --store URL
{
  "ai": {
    "providers": {
      "cloudflare": { "kind": "cloudflare", "accountId": "…", "token": "CF_AI_TOKEN" },
      "aws": { "kind": "aws", "region": "us-east-1", "accessKeyId": "AWS_AI_KEY", "secretAccessKey": "AWS_AI_SECRET" },
      "deepgram": { "kind": "deepgram", "key": "DEEPGRAM_KEY" },
      "exa": { "kind": "exa", "key": "EXA_KEY" }
    },
    "models": {
      "example/chat-small": { "provider": "aws", "task": "Text Generation", "model": "amazon.nova-lite-v1:0" },
      "@cf/deepgram/aura-2-en": { "provider": "deepgram", "task": "Text-to-Speech", "model": "aura-2-en" }
    },
    "toMarkdown": "aws",
    "websearch": "exa"
  }
}
```

A credential is always a **name**; its value is given to `cell
capabilities set` (`--secrets values.json`, `{ "CF_AI_TOKEN": "…" }`),
which seals it to the fleet's key. A provider reads it when it is called.
inKibra's fleets declare `ai` in their stack instead
(deployments/01-inkibra-cell: `cellFleet.ai`, the values in the stack's
`capabilities` secrets).

## Routing

- **`run(model, inputs, options)`.** If `models` has a row for the id, the
  row's provider runs it as the row's `task`, under the row's `model` name
  (the id itself when `model` is unset). Any other id goes to the provider
  of kind `cloudflare`, when there is one, which Cloudflare checks. With
  neither, the call fails as Workers AI does: `5007: No such model <id> or
  task`.
- **`toMarkdown`** and **`websearch`** run on the provider their keys name.
  Unset, they use the `cloudflare` provider; with none, they fail
  (`AI: toMarkdown has no provider in this fleet`, and the same for
  `websearch`).
- `gateway()`, `aiSearch()` and `autorag()` are refused with a message that
  says so, and `queueRequest` (batch) is not provided.

### Alias rows

A row's id is whatever callers ask for; `model` is the provider's own name.
So a row can give any id, including a Workers AI id an application already
calls, to another provider, and the application doesn't change:

```jsonc
"models": {
  // A Workers AI speech id, served by Polly.
  "@cf/deepgram/aura-2-en": {
    "provider": "aws",
    "task": "Text-to-Speech",
    "model": "polly/generative",
    "voices": { "luna": "Ruth", "orion": "Matthew", "*": "Ruth" },
  },
  // A Workers AI streaming recognition id, served by Transcribe.
  "@cf/deepgram/nova-3": { "provider": "aws", "task": "Automatic Speech Recognition", "model": "transcribe/streaming" },
  // An id of your own, on a Bedrock model.
  "example/classifier": { "provider": "aws", "task": "Text Classification", "model": "amazon.nova-pro-v1:0" },
}
```

`voices` maps the caller's `speaker` to the provider's voice, `*` for any
other speaker; without `voices` the caller's speaker is sent as it is.
Rows take precedence over the `cloudflare` provider: an id with a row never
reaches Cloudflare.

### What `models()` answers

`models(params)` lists the rows in Workers AI's shape: each row's id as
`name`, its task's Workers AI name and id, and a property `provider` whose
value is the provider's kind. `task`, `search` and `author` filter them.
With a `cloudflare` provider, Cloudflare's whole catalog follows the rows
(Cloudflare pages it); without one, Cell pages the rows with `page` and
`per_page`. An application can therefore ask `models()` whether an id is
offered: it is when a row names it, or when there is a `cloudflare`
provider and Cloudflare lists it.

A `cloudflare` provider can't be limited to a few models: it serves every
id without a row, and `models()` lists everything it has.

## Providers

| `kind`       | Fields (secret names in capitals)                           | Serves                                                                                                                      |
| ------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare` | `accountId`, `token`, `baseUrl?`                            | any Workers AI model, `models()` (Cloudflare's catalog), `toMarkdown`, `websearch`                                          |
| `aws`        | `region`, `accessKeyId`, `secretAccessKey`, `sessionToken?` | Text Generation, Text Classification, Text Embeddings (Bedrock), Text-to-Image (Nova Canvas), Text-to-Speech (Polly), streaming Automatic Speech Recognition (Transcribe), `toMarkdown` (Textract) |
| `deepgram`   | `key`, `baseUrl?`                                           | Automatic Speech Recognition (batch and WebSocket), Text-to-Speech (Aura)                                                  |
| `exa`        | `key`, `baseUrl?`                                           | `websearch` only                                                                                                            |
| `typesafe`   | `key`, `baseUrl?`                                           | Jev (`typesafe/jev`), Text Classification                                                                                   |
| `encoders`   | none                                                        | Text Embeddings on the node (`@inkibra/encoders/…`): [embeddings.md](embeddings.md)                                         |

`baseUrl` points a provider at another endpoint (a stand-in in tests). A
native provider's answers have Workers AI's shapes but the provider's own
values: token counts, ids, a decision's probabilities.

### `cloudflare`

Workers AI over Cloudflare's REST API (`/ai/run`, `/ai/models/search`,
`/ai/tomarkdown`, `/ai/websearch`), billed to the account whose token the
fleet holds. A run with the `gateway` option goes through that AI Gateway.

**The token.** In Cloudflare's dashboard: My Profile → API Tokens → Create
Token → Custom token, scoped to the one account, with:

- Account · **Workers AI** · **Read** and **Edit** (running models,
  `models()`, `toMarkdown`);
- Account · **AI Gateway** · **Read** (`websearch`).

`websearch` goes through the account's AI Gateway named in the request
(`agents/websearch` sends `default`), and is paid with AI Gateway credits
or a search provider key stored on that gateway
([Cloudflare: Web Search API](https://developers.cloudflare.com/web-search/how-to-use/)).

### `aws`

Bedrock, Polly, Transcribe and Textract in one `region`, signed with an
access key the node holds. There is no instance role or other
credential chain: use an IAM user for AI alone, or temporary keys with
`sessionToken`, which you rotate.

| Task (row `task`)            | Service and call                                             | Row `model`                                    | IAM action                                                   |
| ---------------------------- | ------------------------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------ |
| Text Generation              | Bedrock Converse                                             | a Bedrock model or inference profile id         | `bedrock:InvokeModel`                                        |
| Text Generation, `stream: true` | Bedrock ConverseStream                                    | same                                           | `bedrock:InvokeModelWithResponseStream`                      |
| Text Classification          | Bedrock Converse, answered in Clef's decision shape          | same                                           | `bedrock:InvokeModel`                                        |
| Text Embeddings              | Bedrock InvokeModel, answered as Workers AI's text embeddings: Titan Text Embeddings a text a call (`dimensions` passed on), Cohere Embed a batch a call (`input_type` passed on, `search_document` unless given) | `amazon.titan-embed-text-v2:0`, `cohere.embed-english-v3`, … | `bedrock:InvokeModel`                                        |
| Text-to-Image                | Bedrock InvokeModel, Nova Canvas (`TEXT_IMAGE`, `IMAGE_VARIATION`) | a Nova Canvas id                          | `bedrock:InvokeModel`                                        |
| Text-to-Speech               | Polly SynthesizeSpeech (`text`, `speaker`, `encoding`)       | `polly/generative`, `polly/neural`, …           | `polly:SynthesizeSpeech`                                     |
| Automatic Speech Recognition | Transcribe streaming, behind Nova-3's WebSocket protocol     | any (for example `transcribe/streaming`)        | `transcribe:StartStreamTranscriptionWebSocket`               |
| `toMarkdown`                 | Textract DetectDocumentText for PDFs and images              | none                                           | `textract:DetectDocumentText`                                |

Grant only what the rows use:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": ["arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-lite-v1:0"]
    },
    { "Effect": "Allow", "Action": "polly:SynthesizeSpeech", "Resource": "*" },
    { "Effect": "Allow", "Action": "transcribe:StartStreamTranscriptionWebSocket", "Resource": "*" },
    { "Effect": "Allow", "Action": "textract:DetectDocumentText", "Resource": "*" }
  ]
}
```

- **Bedrock access.** Bedrock enables its serverless models in every
  commercial region, so IAM is the only gate for Amazon's models
  ([AWS, October 2025](https://aws.amazon.com/about-aws/whats-new/2025/10/amazon-bedrock-automatic-enablement-serverless-foundation-models)).
- **Inference profiles.** In a region where a model runs only through a
  cross-region inference profile, use the profile's id as the row's `model`
  (for example `us.amazon.nova-lite-v1:0`), and grant the profile in IAM as
  well as the models it routes to.

Limits:

- **Polly:** the engine is the row's `model` after `polly/`
  (`polly/generative`, `polly/neural`). Without `model`, the row's id is
  sent as the engine, which Polly refuses. The voice is the caller's
  `speaker`, mapped by `voices`; it must exist for that engine in the
  region.
- **Transcribe** runs only as a stream (`{ websocket: true }`; otherwise
  `5007: … transcribes a stream only`), takes linear16 audio only (16 kHz
  unless `sample_rate` says otherwise), and transcribes `en-US` unless the
  inputs give `language`. `Finalize` has nothing to flush.
- **Textract** reads images and single-page PDFs. A PDF with more pages
  comes back as a conversion `error` (its asynchronous API isn't built).
  HTML, Markdown, CSV, XML and plain text are converted on the node.
- **No text-to-image in us-east-1.** The provider speaks Nova Canvas, which
  is retired, and Bedrock has no active text-to-image model there; serve
  image ids from a `cloudflare` provider.

### `deepgram`

Deepgram's own API (`api.deepgram.com`) for the models Workers AI hosts
from Deepgram. The row's `model` is Deepgram's name (`nova-3`,
`aura-2-en`; a `@cf/deepgram/` prefix is stripped).

- **Automatic Speech Recognition:** with `{ websocket: true }`, Deepgram's
  streaming `/v1/listen`, the inputs as its query (Nova-3's stream
  protocol). Batch runs take Nova-3's input: `audio` as
  `{ body, contentType }`, not a base64 string or a byte array.
- **Text-to-Speech:** `/v1/speak` with Aura's input (`text`, `speaker`,
  default `luna`, `encoding`, `sample_rate`).

**The key:** in the Deepgram console, open the project → API Keys → create
a key (the Member role is enough).

### `exa`

Exa's search API (`api.exa.ai`) behind `websearch()`, answered in Workers
AI's websearch shape (at most 20 results, 10 by default). It runs no
models. **The key:** create an API key in Exa's dashboard.

### `typesafe`

TypeSafe's System One API (`api.typesafe.ai`) for Jev, answered as Workers
AI wraps `typesafe/jev`. Give it a row:

```json
"typesafe/jev": { "provider": "typesafe", "task": "Text Classification" }
```

The adapter has not yet been checked against TypeSafe's live API; its
envelope is taken to be the result Workers AI wraps.

## Credentials

`cell capabilities set` needs a value for every name the providers give
(or one the document already holds), and refuses a value written where a
name belongs:

```sh
bunx cell capabilities set --fleet F --file capabilities.json --secrets values.json --store URL
bunx cell capabilities show --fleet F --store URL   # the catalog, and the credentials by name
```

Each value is sealed to the fleet's key, bound to the fleet, in
`routing/<fleet>/capabilities.json`. The nodes read the document again
within 15 seconds of a change, so a rotated value or a changed catalog
needs no deploy. No app's environment holds them, and no app is
redeployed for them.

### `encoders`

The node's own text-embedding models, embedded on the node by its
embeddings helper: no credential, no outbound host, nothing billed
([embeddings.md](embeddings.md) has the models, their quality and what to
use them for).

```jsonc
"providers": { "local": { "kind": "encoders" } }
```

- Ids are `@inkibra/encoders/<model>`. With the provider, they need no
  row, and `models()` lists them as Text Embeddings. Without it they are
  `5007`; they never go to the `cloudflare` provider.
- A row may not give another id to one of them: vectors of different
  models do not compare, so `cell capabilities set` refuses a row on this
  provider whose id is not an `@inkibra/encoders/…` id.
- Input and answer are Workers AI's text embeddings', except that
  `pooling` may only be `mean`.

## Outbound hosts

The node calls the providers, as Cloudflare does: a Worker's `outbound`
hosts need not name them.

## Verify

1. **The credentials, outside Cell:**
   ```sh
   curl -s "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/ai/models/search?per_page=1" -H "Authorization: Bearer $CF_AI_TOKEN"
   curl -s https://api.deepgram.com/v1/projects -H "Authorization: Token $DEEPGRAM_KEY"
   aws bedrock-runtime converse --region us-east-1 --model-id amazon.nova-lite-v1:0 \
     --messages '[{"role":"user","content":[{"text":"Say ok"}]}]'
   aws polly synthesize-speech --region us-east-1 --engine generative --voice-id Ruth \
     --output-format mp3 --text ok /tmp/ok.mp3
   curl -s https://api.exa.ai/search -H "x-api-key: $EXA_KEY" -H 'content-type: application/json' \
     -d '{"query":"example","numResults":1}'
   ```
2. **The credentials:** `bunx cell capabilities show …` names every
   credential the catalog names.
3. **The binding:** from the Worker, `await env.AI.models()` lists each row
   (with its `provider`), then Cloudflare's catalog if there is a
   `cloudflare` provider; run one id of each row, and `toMarkdown` and
   `websearch` if configured.
4. **When a call fails,** the binding throws the reason; the node's
   helper logs what it could not answer (`/var/lib/cell/run/capabilities.log`
   on a node):
   - `AI: this fleet has no value for NAME`: the capabilities document
     holds no value for it;
   - `this fleet declares no capabilities`: the fleet has no document
     (`cell capabilities set`);
   - `5007: No such model`: the id has no row and there is no `cloudflare`
     provider;
   - `AWS bedrock-runtime`, `AWS polly`, `Deepgram`, each with the
     provider's status and message: a permission, region or key problem.

## Status

Every provider is tested against stand-ins of its API that answer in
recorded Workers AI shapes, each call through the node's helper as an app
makes it (`cloudflare/ai/binding.test.ts`, `drills/ai-mail.ts`). The
`cloudflare` provider runs on `work` (GitSpace's install): `models()`,
text generation, decisions (Clef), speech, images (FLUX, multipart
included) and Nova-3's live stream, from a Worker that holds no
credential. The AWS provider (Bedrock decisions, Polly,
Transcribe streaming, Textract) has also run against AWS; the `deepgram`,
`exa` and `typesafe` providers have not yet run against the services
themselves. Jev is not served by Workers AI's REST API (`typesafe/jev`
answers `7000: No route for that URI`): serve it with the `typesafe`
provider.
