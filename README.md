<p align="center">
  <a href="https://ctxflow.sh">
    <img src="https://raw.githubusercontent.com/ctxflow-sh/n8n-nodes-ctxflow/main/.github/assets/ctxflow-banner.png" alt="ctxflow.sh" width="720">
  </a>
</p>

<h3 align="center">See what your n8n AI agents really do.</h3>

<p align="center">
  The question, the answer, every model call, tool and document behind it, and each step of the workflow.<br>
  One node, no code.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@ctxflow/n8n-nodes-observer"><img src="https://img.shields.io/npm/v/@ctxflow/n8n-nodes-observer?label=npm&color=27D3E0" alt="npm"></a>
  <a href="https://github.com/ctxflow-sh/n8n-nodes-ctxflow/actions/workflows/ci.yml"><img src="https://github.com/ctxflow-sh/n8n-nodes-ctxflow/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="https://docs.ctxflow.sh"><img src="https://img.shields.io/badge/docs-docs.ctxflow.sh-27D3E0" alt="Documentation"></a>
</p>

<p align="center">
  <a href="https://ctxflow.sh"><b>Website</b></a> ·
  <a href="https://docs.ctxflow.sh"><b>Documentation</b></a> ·
  <a href="#quickstart"><b>Quickstart</b></a> ·
  <a href="https://github.com/ctxflow-sh/ctxflow-core"><b>Self-host</b></a> ·
  <a href="https://app.ctxflow.sh"><b>Try the open beta</b></a>
</p>

---

## Why

An AI Agent in n8n gives you an answer. When the answer is wrong, you need to know why: what the
model received, which tools it called, which documents it read. `@ctxflow/n8n-nodes-observer` is the
[n8n](https://n8n.io) community node for [ctxflow](https://ctxflow.sh), observability for AI agents
that work with retrieved context. Add it after your AI Agent and every turn is in ctxflow:

- **Conversations**: each question and answer, grouped by conversation and by user.
- **Model calls**: model, provider, tokens, messages and generated text.
- **Tools and documents**: each tool call with its arguments and result, and the documents that a
  vector store returned.
- **Workflows**: each execution as a pipeline run, with one step for each node that ran.
- **Scores and prompts**: send the vote of a user, and change a prompt without touching the workflow.

<p align="center">
  <img src="https://raw.githubusercontent.com/ctxflow-sh/n8n-nodes-ctxflow/main/.github/assets/workflow.png" alt="An n8n workflow with an AI Agent, its model, memory and tools, and the ctxflow node after the agent" width="720">
</p>

**Made to stay out of the way.** When ctxflow does not answer, recording does not stop your workflow.
Turn off **Send Text** and no text of the questions and answers leaves n8n. The node has no runtime
dependencies.

## Quickstart

1. [Install](#install) `@ctxflow/n8n-nodes-observer` in n8n.
2. Create a project and an ingest key in [ctxflow](https://app.ctxflow.sh), or in your own
   [self-hosted server](https://github.com/ctxflow-sh/ctxflow-core), and add the
   [credential](#credential).
3. Connect the **ctxflow** node after your AI Agent and set the question and the conversation.
   [Turn > Record](#turn--record) has a workflow to copy and paste.
4. Send a message. The turn is in **Conversations**.

## Operations

| Resource and operation                       | Use it to                                                                                                                | Where to put it            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| [Turn > Record](#turn--record)               | See each question and answer of an AI Agent, with its model calls, tokens, tools and documents. n8n needs no other setup | After the AI Agent         |
| [Turn > Link to Trace](#turn--link-to-trace) | Add the conversation and the user to the traces that n8n already exports to ctxflow with OpenTelemetry                   | After the AI Agent         |
| [Workflow > Record](#workflow--record)       | See each execution of a workflow as a pipeline run, with one step for each node                                          | At the end of the workflow |
| [Score > Create](#score--create)             | Send a score of an answer, such as the vote of a user                                                                    | Where you have the score   |
| [Prompt > Get](#prompt--get)                 | Change a prompt in ctxflow and not in the workflow                                                                       | Before the AI Agent        |

For one AI Agent, use **Turn > Record** or **Turn > Link to Trace**, never both: each turn would be
in ctxflow twice.

## Install

In n8n, go to **Settings > Community Nodes > Install** and enter `@ctxflow/n8n-nodes-observer`. See
the [n8n guide to community nodes](https://docs.n8n.io/integrations/community-nodes/installation/).

n8n 3 does not let you install community packages that n8n has not verified, unless you allow them.
This node is not verified: set `N8N_UNVERIFIED_PACKAGES_ENABLED=true` in the environment of n8n and
restart it. Without it, **Community Nodes** has no **Install** button. If you installed the node in
n8n 2, set it before you upgrade: without it, n8n 3 may stop loading the node.

## Credential

Create a **Ctxflow API** credential:

| Field      | Value                                                                              |
| ---------- | ---------------------------------------------------------------------------------- |
| Server URL | Address of your ctxflow server. The default is `https://app.ctxflow.sh`            |
| Ingest Key | An ingest key of your ctxflow project. The key selects the project and environment |

n8n tests the credential when you save it.

## Turn > Record

Connect the node after the AI Agent: resource **Turn**, operation **Record**.

| Parameter              | Value                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| AI Agent Node          | Name of the AI Agent node. The default is the previous node                                 |
| Question               | Text of the user                                                                            |
| Answer                 | Text of the agent. The default is `{{ $json.output }}`                                      |
| Conversation ID        | Turns with the same ID are one conversation                                                 |
| End User ID            | Option. ID of the person who asked                                                          |
| Document ID Field      | Option. Metadata field of the retrieved documents with the ID of the source                 |
| Include Workflow Steps | Option, off by default. See [Workflow > Record](#workflow--record)                          |
| Prompt Name            | Option. Name of the ctxflow prompt that the AI Agent used. See [Prompt > Get](#prompt--get) |
| Prompt Version         | Option. Version of that prompt                                                              |
| Send Text              | Option, on by default. When off, no text of the questions and answers leaves n8n            |

Usual expressions for **Question** and **Conversation ID**:

| Trigger | Question                                                    | Conversation ID                                             |
| ------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| Chat    | `{{ $('When chat message received').item.json.chatInput }}` | `{{ $('When chat message received').item.json.sessionId }}` |
| Webhook | `{{ $('Webhook').item.json.body.question }}`                | `{{ $('Webhook').item.json.body.sessionId }}`               |

The node passes each item on unchanged and adds `ctxflow`:

```json
{ "output": "…", "ctxflow": { "traceId": "…", "spanId": "…", "sent": true } }
```

`sent` is `true` only when ctxflow accepted the data. `warning` is added when something is missing
or could not be sent: for example an empty question, or an expression that gave nothing. If the AI
Agent did not run in this execution, nothing is sent and there are no ids.

**Example: a chat agent.** `Chat Trigger > AI Agent > ctxflow`. Copy this JSON, paste it on an empty
n8n canvas and add your model and ctxflow credentials.

```json
{
	"nodes": [
		{
			"name": "When chat message received",
			"type": "@n8n/n8n-nodes-langchain.chatTrigger",
			"typeVersion": 1.1,
			"position": [0, 0],
			"parameters": {}
		},
		{
			"name": "AI Agent",
			"type": "@n8n/n8n-nodes-langchain.agent",
			"typeVersion": 3,
			"position": [240, 0],
			"parameters": {}
		},
		{
			"name": "OpenAI Chat Model",
			"type": "@n8n/n8n-nodes-langchain.lmChatOpenAi",
			"typeVersion": 1.3,
			"position": [160, 220],
			"parameters": {}
		},
		{
			"name": "Calculator",
			"type": "@n8n/n8n-nodes-langchain.toolCalculator",
			"typeVersion": 1,
			"position": [360, 220],
			"parameters": {}
		},
		{
			"name": "ctxflow",
			"type": "@ctxflow/n8n-nodes-observer.ctxflow",
			"typeVersion": 1,
			"position": [600, 0],
			"parameters": {
				"question": "={{ $('When chat message received').item.json.chatInput }}",
				"conversationId": "={{ $('When chat message received').item.json.sessionId }}"
			}
		}
	],
	"connections": {
		"When chat message received": {
			"main": [[{ "node": "AI Agent", "type": "main", "index": 0 }]]
		},
		"AI Agent": { "main": [[{ "node": "ctxflow", "type": "main", "index": 0 }]] },
		"OpenAI Chat Model": {
			"ai_languageModel": [[{ "node": "AI Agent", "type": "ai_languageModel", "index": 0 }]]
		},
		"Calculator": { "ai_tool": [[{ "node": "AI Agent", "type": "ai_tool", "index": 0 }]] }
	}
}
```

To record the turns of agents that fail, set **On Error** of the AI Agent to **Continue**.

## Turn > Link to Trace

n8n can export its own traces with OpenTelemetry. Those turns have no conversation and no user. Use
**Link to Trace** to add them.

Set up n8n to export its traces to ctxflow, with these environment variables:

```sh
N8N_OTEL_ENABLED=true
N8N_OTEL_EXPORTER_OTLP_ENDPOINT=https://app.ctxflow.sh
N8N_OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <your ingest key>
```

- The endpoint is the address of your ctxflow server without `/v1/traces`: n8n adds it.
- Use an ingest key of the same project and environment as the key of the credential.
- `N8N_OTEL_TRACES_INJECT_OUTBOUND` must stay on (the default). The node learns the trace of the
  execution from the header that n8n adds to its requests.
- `N8N_OTEL_TRACES_INCLUDE_NODE_SPANS` must stay on (the default). Without the spans of the nodes,
  the traces of n8n have no turns to link. The node cannot detect this and still reports
  `sent: true`.
- By default n8n exports only production executions. In a manual run nothing is linked, and
  `warning` says so.

Then connect the node after the AI Agent: resource **Turn**, operation **Link to Trace**.

| Parameter       | Value                                                       |
| --------------- | ----------------------------------------------------------- |
| AI Agent Node   | Name of the AI Agent node. The default is the previous node |
| Conversation ID | Turns with the same ID are one conversation                 |
| End User ID     | Option. ID of the person who asked                          |

The node passes each item on unchanged and adds `ctxflow`, where `traceId` is the trace of n8n:

```json
{ "output": "…", "ctxflow": { "traceId": "…", "spanId": "…", "sent": true } }
```

For each run of the AI Agent the node sends one span to that trace, with the conversation ID, the
end user ID and the time of the run. It sends no text: this operation does not add the question and
the answer to the turn. Give at least one of the two IDs.

**Example.** `Chat Trigger > AI Agent > ctxflow`, with **Turn > Link to Trace** and **Conversation
ID** `{{ $('When chat message received').item.json.sessionId }}`: the turn that n8n exports is in
the conversation of that chat.

## Workflow > Record

To see one execution of a workflow in ctxflow as a pipeline run:

- For a workflow with or without an AI Agent, add the node at its end: resource **Workflow**,
  operation **Record**. It has no fields to fill.
- For a workflow with an AI Agent that already has **Turn > Record**, turn on its option **Include
  Workflow Steps**. The run holds the turns, each one inside the step of its AI Agent.

The run has the name of the workflow and one step for each node that ran, with its name, its times,
whether it failed and which steps it got data from. Models, memory, tools and ctxflow nodes are not
steps. One execution of the ctxflow node gives one run, however many items it receives. **Workflow >
Record** passes each item on unchanged and adds `ctxflow`, with the ids of the run.

A step has the status that n8n records for the node, and ctxflow shows a run with a failed step as
failed, also when the workflow went on. With **On Error** set to continue, n8n records many nodes,
such as **Code**, **HTTP Request** and **Edit Fields**, as successful and puts the error in the
items: their steps are not failed, as in the n8n editor. **Stop and Error** is recorded as failed.

**Example.** `Webhook > HTTP Request > IF > (Edit Fields | Slack) > ctxflow`, with **Workflow >
Record**, gives a run with four steps: the branch that did not run is not in it.

In a loop, each execution of the node sends the steps that are new since the last one that ctxflow
accepted. The run is complete after the last execution of the node.

## Score > Create

Send a score of an answer to ctxflow: resource **Score**, operation **Create**. Each item gives one
score.

| Parameter   | Value                                                                               |
| ----------- | ----------------------------------------------------------------------------------- |
| Trace ID    | `ctxflow.traceId` from the output of **Turn > Record**. The default reads it        |
| Span ID     | `ctxflow.spanId` from the same output. The default reads it. Empty: the whole trace |
| Score Field | Name of the score field. ctxflow creates it when your project does not have it      |
| Value Type  | **Number** (0 to 1, 1 is best), **Like** (true or false) or **Text**                |
| Value       | The score                                                                           |
| Comment     | Option                                                                              |
| Source      | Option. **End User** (default) or **API**                                           |
| Author      | Option. Who gave the score                                                          |

The item goes on unchanged, and its `ctxflow` gets `score`:

```json
{ "ctxflow": { "traceId": "…", "score": { "field": "helpful", "sent": true } } }
```

**Example: the vote of a user.** Return `ctxflow` in the answer of your chat or webhook. Your
application keeps the `traceId` and the `spanId` of each answer, and posts them with the vote to a
webhook: `{ "traceId": "…", "spanId": "…", "vote": true }`.

```json
{
	"nodes": [
		{
			"name": "Webhook",
			"type": "n8n-nodes-base.webhook",
			"typeVersion": 2,
			"position": [0, 0],
			"parameters": { "httpMethod": "POST", "path": "vote" }
		},
		{
			"name": "ctxflow",
			"type": "@ctxflow/n8n-nodes-observer.ctxflow",
			"typeVersion": 1,
			"position": [240, 0],
			"parameters": {
				"resource": "score",
				"operation": "create",
				"traceId": "={{ $json.body.traceId }}",
				"spanId": "={{ $json.body.spanId }}",
				"scoreField": "helpful",
				"valueType": "like",
				"likeValue": "={{ $json.body.vote }}"
			}
		}
	],
	"connections": {
		"Webhook": { "main": [[{ "node": "ctxflow", "type": "main", "index": 0 }]] }
	}
}
```

## Prompt > Get

Use a prompt that you manage in ctxflow: resource **Prompt**, operation **Get**. It gives the text
of a live version, so that you change the prompt in ctxflow and not in the workflow.

| Parameter       | Value                                                                                 |
| --------------- | ------------------------------------------------------------------------------------- |
| Prompt Name     | Name of the prompt in ctxflow                                                         |
| Conversation ID | The same ID always gets the same version. Empty: a random version for each item       |
| Variables       | Values for the `{{name}}` variables of the text. A variable with no value is an error |
| Fallback Text   | Option. Text to use when ctxflow does not answer or has no such prompt                |

The item goes on unchanged, and its `ctxflow` gets `prompt`:

```json
{ "ctxflow": { "prompt": { "name": "support", "version": 2, "text": "…" } } }
```

With the fallback text, `version` is `null` and `warning` says why. Without a fallback text, the
node fails.

**Example: a chat with a managed prompt.**
`Chat Trigger > ctxflow (Prompt > Get) > AI Agent > ctxflow (Turn > Record)`. The **System Message**
of the agent is the text of the prompt, and **Turn > Record** has the options **Prompt Name** and
**Prompt Version**, so that ctxflow shows which version each model call used. Create a prompt named
`support` in ctxflow and publish it first.

```json
{
	"nodes": [
		{
			"name": "When chat message received",
			"type": "@n8n/n8n-nodes-langchain.chatTrigger",
			"typeVersion": 1.1,
			"position": [0, 0],
			"parameters": {}
		},
		{
			"name": "Get Prompt",
			"type": "@ctxflow/n8n-nodes-observer.ctxflow",
			"typeVersion": 1,
			"position": [220, 0],
			"parameters": {
				"resource": "prompt",
				"operation": "get",
				"promptName": "support",
				"promptKey": "={{ $json.sessionId }}"
			}
		},
		{
			"name": "AI Agent",
			"type": "@n8n/n8n-nodes-langchain.agent",
			"typeVersion": 3,
			"position": [440, 0],
			"parameters": {
				"options": { "systemMessage": "={{ $json.ctxflow.prompt.text }}" }
			}
		},
		{
			"name": "OpenAI Chat Model",
			"type": "@n8n/n8n-nodes-langchain.lmChatOpenAi",
			"typeVersion": 1.3,
			"position": [440, 220],
			"parameters": {}
		},
		{
			"name": "ctxflow",
			"type": "@ctxflow/n8n-nodes-observer.ctxflow",
			"typeVersion": 1,
			"position": [800, 0],
			"parameters": {
				"question": "={{ $('When chat message received').item.json.chatInput }}",
				"conversationId": "={{ $('When chat message received').item.json.sessionId }}",
				"options": {
					"promptName": "={{ $('Get Prompt').item.json.ctxflow.prompt.name }}",
					"promptVersion": "={{ $('Get Prompt').item.json.ctxflow.prompt.version }}"
				}
			}
		}
	],
	"connections": {
		"When chat message received": {
			"main": [[{ "node": "Get Prompt", "type": "main", "index": 0 }]]
		},
		"Get Prompt": { "main": [[{ "node": "AI Agent", "type": "main", "index": 0 }]] },
		"AI Agent": { "main": [[{ "node": "ctxflow", "type": "main", "index": 0 }]] },
		"OpenAI Chat Model": {
			"ai_languageModel": [[{ "node": "AI Agent", "type": "ai_languageModel", "index": 0 }]]
		}
	}
}
```

## What is sent

**Turn > Link to Trace** sends only the IDs. **Score > Create** sends the fields of the score.
**Prompt > Get** sends only the name of the prompt: the Conversation ID and the variables stay in
n8n.

For the workflow steps (**Workflow > Record**, and **Include Workflow Steps**): the workflow ID and
name, the execution ID and, for each step, the node name, start and end time, whether it failed, the
type of the error and the steps it got data from. Never the data of the items, the parameters of the
nodes or the error messages, whatever **Send Text** says.

**Turn > Record** sends one trace for each item (with the workflow steps, one trace for each
execution) to `<Server URL>/v1/traces` (OTLP/JSON):

| Part          | Data                                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| Turn          | Agent node name, question, answer, conversation ID, end user ID, workflow ID and name, execution ID      |
| Prompt        | With **Prompt Name**: name and version, on the turn and on the model calls of the agent                  |
| Model call    | Model, provider, input and output tokens, the messages of the call and the generated text                |
| Tool call     | Tool name, call ID, arguments and result                                                                 |
| Retrieval     | For a vector store used as a tool: also, for each document, its source ID and a SHA-256 hash of its text |
| AI Agent Tool | The sub-agent with its question, its answer, its model calls and its tools                               |
| All of them   | Start time, end time, status and, on failure, the type and the message of the error                      |

Credentials, model options and the data of other nodes are not sent.

With **Send Text** off, the question, the answer, the messages, the generated text, the tool
arguments, the tool results and the error messages are not sent. IDs, names, tokens and text hashes
are still sent. Texts are also not sent when the value of **Send Text** is not exactly true or
false, for example when its expression gives nothing. The node does the same when the redaction
setting of the workflow applies to the execution.

The names of the workflow and its nodes are sent also when the workflow redacts its execution data.
A disabled node counts as a step, because n8n records it.

## Tested versions

n8n 2.50 and 3.7, with the AI Agent node in versions 2.2 and 3. A self-hosted ctxflow must be 0.8.0 or
later.

## Limits

### All operations

- One execution of the node waits at most 10 seconds in total for ctxflow. It does not retry and
  does not follow redirects.
- **Turn** and **Workflow** do not stop the workflow because ctxflow does not answer or refuses the
  data: they report `sent: false` with the reason. A wrong setting, such as an **AI Agent Node**
  that does not exist, does stop it. With **On Error** = **Continue (using error output)**, their
  items still leave through the normal output.
- **Score > Create** and **Prompt > Get** fail when they cannot do their work. With **On Error** set
  to continue, the item that goes on has only `error`: its other fields are lost. **Continue (using
  error output)** keeps them.

### Turn > Record

Where a limit is about which run of the AI Agent an item comes from, it also holds for **Turn > Link
to Trace**.

- The node reads the run data of the execution, which n8n does not document. If a version of n8n
  changes it, the turn is still sent with question, answer, conversation and user, and `warning`
  says what is missing.
- When the node cannot tell for certain which call or which item something belongs to, it leaves it
  out and says so in `warning`. For example, two calls of a tool with the same arguments in an
  earlier step of the agent are sent without their call ID.
- If one run of the AI Agent handles several items, the model calls are not sent: n8n does not say
  which item each call belongs to. To get them, process one item at a time, for example with **Loop
  Over Items**.
- After an AI Agent that used tools, n8n can lose the link between items when the agent is connected
  to an output that is not the first one, such as the loop output of **Loop Over Items**. There,
  `$('Node').item` gives nothing. Use for example
  `{{ $('Loop Over Items').first(1, $runIndex).json.question }}`.
- A turn has model calls, tools and times only when the node is certain which run of the AI Agent
  its item comes from. The links that n8n keeps between items are not always true, so the node
  trusts only these ways from the agent to the ctxflow node:
  - The ctxflow node is right after the AI Agent.
  - Each node between them is **Edit Fields**, **IF** (version 2 or later), **Switch** (version 2 or
    later), **Filter**, **Sort**, **Limit**, **No Operation** or **Loop Over Items**, also through
    its **done** output.
  - Any other node between them received exactly one item in that run, from one node. For example, a
    **Code** node or a second agent inside a loop that processes one item at a time.
- If a node receives one item and returns several, for example **Split Out**, each returned item
  gets the model calls and tokens of the same run of the agent. Put the ctxflow node before it.
- In all other cases the turn is sent with question, answer, conversation and user, but without
  model calls, tools and times, and `warning` says so. For example: a **Code** node, an **HTTP
  Request** or a sub-workflow that received several items, or a **Merge** with several inputs. Put
  the ctxflow node right after the AI Agent, inside the loop if there is one.
- With a **Model Selector**, the model calls are sent when the selector is connected to one AI Agent
  that has run once so far in the execution. In a loop, they are sent only for the first iteration.
  When they are not sent, `warning` says so.
- With AI Agent versions before 3, n8n does not always say which run of the agent called a tool. The
  node tells it from the times of the runs, and leaves the call out with a `warning` when two runs
  of the agent overlap.
- With versions of the AI Agent before 3, do not connect one tool node both to an agent and to its
  sub-agent. n8n mixes the records of their calls, so a call can appear under the wrong one of the
  two. Use a copy of the tool node for each.
- Documents are recognized only for vector store nodes used directly as a tool of the agent, with
  their metadata included.
- What happens inside another workflow that a tool calls is not sent.

### Turn > Link to Trace

- The node links a turn only when it is certain which run of the AI Agent the item comes from. The
  rule is the one of **Turn > Record** (see above). When it is not certain, nothing is linked for
  that item: it has `sent: false` and `warning` says why.
- When one run of the AI Agent handles several items, the run is linked only if the ctxflow node
  sees all of them and they have the same conversation and the same user. After a node that drops
  some of them, such as a **Filter**, nothing is linked. To link each one, process one item at a
  time, for example with **Loop Over Items**.
- When only one user is linked in an execution, ctxflow gives that user to every turn of the
  execution, also to turns that have no link: those of agents without a ctxflow node, and of items
  that do not reach it or cannot be linked. Do not link only some customers of one execution.

### Workflow steps

- Nodes that run after the ctxflow node are not seen, and a workflow that stops on an error before
  the node sends nothing. Put the node at the end.
- Do not use the workflow steps together with the OpenTelemetry export of n8n for the same workflow,
  or each step is in ctxflow twice.
- With several ctxflow nodes in one execution, each one sends the whole run so far. ctxflow keeps
  one copy of each step.
- ctxflow shows the first 2000 steps of a run.
- With **Include Workflow Steps**, all the turns of an execution are in one trace. When only one
  user ID is in it, ctxflow shows that user on every turn of the execution. If one execution handles
  several customers, set **End User ID** for all of them or for none. Each turn of the execution
  also shows the scores of the others: leave the option off if you score the turns of several
  customers.

### Score > Create

- A misspelled **Score Field** makes a new field in your project.
- ctxflow also accepts a score for a trace that it does not have: `sent: true` does not prove that
  the turn exists.
- When the expression of **Span ID** gives nothing, the score is of the whole trace.
- Items go to ctxflow in groups of 100. ctxflow refuses the same field twice for the same trace and
  span in one group.

### Prompt > Get

- The node downloads a prompt once in each execution and keeps no copy between executions. The
  fallback text is also used when the Ingest Key is wrong.
- ctxflow shows the prompt of a turn from its model calls. A turn without model calls shows none,
  and the calls of a sub-agent are not marked.

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report a vulnerability
in private, as [SECURITY.md](SECURITY.md) says.

## License

[MIT](LICENSE)
